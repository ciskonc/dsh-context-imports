#!/usr/bin/env node
// 测试纪律扫描 — 方案 §3.1（v0.2）：Playwright/UI 测试源码禁止脆弱交互与假点击。
// 规则：
//   R1 `force: true`            — force 只跳过非必要 actionability 检查，失去遮挡/稳定性保护（方案 §4 点得中）
//   R2 `.dispatchEvent(`        — 合成事件不经过真实输入管线
//   R3 evaluate 内 HTMLElement.click() — 只禁 DOM 原生 click；Playwright Locator.click/ElementHandle.click 合法（v0.2 消歧）
//   R4 固定 `waitForTimeout(`   — 固定等待是竞态温床，用 locator.waitFor / expect(...).toBeVisible 替代
//   R5 跨会话用例禁 runPlugin    — runPlugin 每次调用新建插件实例，跨会话行为必测不真；须 runPluginMulti（铁律 23 实录）。
//       判据：文件名含 multi/cross 或文件含 `cross-session` 标记时出现 `runPlugin(`（不含 Multi 后缀）
// 用法：node scripts/check-test-discipline.mjs [--selftest]
// 扫描范围：仓内测试源码（*.test.* / *.spec.* / tests/**）——git ls-files 后按上述模式过滤
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, basename } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..')

const RULES = [
  { id: 'R1-force', re: /force:\s*true/, why: 'force skips actionability checks' },
  { id: 'R2-dispatchEvent', re: /\.dispatchEvent\(/, why: 'synthetic event bypasses input pipeline' },
  { id: 'R3-dom-click-in-evaluate', re: /evaluate\([^)]*\)?[^]*?HTMLElement\.click\(/, why: 'DOM native click inside evaluate' },
  { id: 'R4-waitForTimeout', re: /waitForTimeout\(/, why: 'fixed sleep instead of state-based wait' },
]

const CROSS_FILE = /(multi|cross)/i
const CROSS_MARKER = /cross-session/
const runPluginBare = /\brunPlugin\(/ // runPluginMulti( 不含 'runPlugin(' —— 有 Multi 后缀不命中

function isTestFile(p) {
  return /\.test\.(mjs|ts|js)$|\.spec\.(mjs|ts|js)$|^tests\//.test(p.replaceAll('\\', '/'))
}

export function scanText(text, filePath = 'sample.test.mjs') {
  const failures = []
  const crossSession = CROSS_FILE.test(basename(filePath)) || CROSS_MARKER.test(text)
  for (const { id, re, why } of RULES) {
    const m = text.match(re)
    if (m) failures.push(`${filePath}: ${id} (${why})`)
  }
  if (crossSession && runPluginBare.test(text)) {
    failures.push(`${filePath}: R5-runPlugin (cross-session case must use runPluginMulti)`)
  }
  return failures
}

function selftest() {
  const ok = (cond, msg) => { if (!cond) { console.error('[check-test-discipline] SELFTEST FAIL: ' + msg); process.exit(1) } }
  const clean = `
    await page.getByRole('button', { name: 'Save' }).click()
    await expect(page.getByText('Saved')).toBeVisible()
    const inst = runPluginMulti(cfg, [sessionA, sessionB])
  `
  ok(scanText(clean, 'ui.spec.mjs').length === 0, '① clean sample must be zero-hit')
  const badSamples = [
    ['R1-force', "el.click({ force: true })"],
    ['R2-dispatchEvent', "await el.dispatchEvent('click')"],
    ['R3-dom-click', "await page.evaluate(() => { document.querySelector('#s').HTMLElement.click() })"],
    ['R4-waitForTimeout', "await page.waitForTimeout(3000)"],
  ]
  for (const [id, sample] of badSamples) {
    const hits = scanText(sample, 'ui.spec.mjs')
    ok(hits.some((x) => x.includes(id)), `② ${id} bad sample must be red`)
    ok(hits.length === 1, `② ${id} must not over-report, got ${JSON.stringify(hits)}`)
  }
  ok(scanText("runPlugin(cfg)", 'sessions-multi.spec.mjs').length === 1, '② R5 bare runPlugin in cross-session file must be red')
  ok(scanText("runPluginMulti(cfg, ss)", 'sessions-multi.spec.mjs').length === 0, '② R5 runPluginMulti must be green')
  ok(scanText("runPlugin(cfg)", 'single-session.spec.mjs').length === 0, '② R5 runPlugin in single-session file is allowed')
  console.log('[check-test-discipline] SELFTEST PASS (① clean zero-hit → ② bad red → ③ patterns disambiguated)')
}

function runReal() {
  let files
  try {
    files = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(Boolean)
  } catch (e) {
    console.error('[check-test-discipline] ERROR: git ls-files failed: ' + e.message)
    process.exit(1)
  }
  const targets = files.filter(isTestFile)
  const failures = []
  for (const f of targets) {
    let text
    try { text = readFileSync(join(ROOT, f), 'utf8') } catch { continue }
    failures.push(...scanText(text, f))
  }
  console.log(`[check-test-discipline] scanned ${targets.length} test files, ${failures.length} violations`)
  if (failures.length) { for (const x of failures) console.error('[check-test-discipline] ' + x); process.exit(1) }
  console.log('[check-test-discipline] PASS')
}

if (process.argv.includes('--selftest')) selftest()
else runReal()
