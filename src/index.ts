/**
 * dsh-context-imports — host half.
 *
 * Expands Claude Code-style `@path` imports found in workspace instruction
 * files (AGENTS.md / CLAUDE.md) and injects the referenced files into model
 * context via the official `agent/created` scene ledger + `agent/pre-step`
 * waterfall. Optionally merges an explicit `files` list.
 *
 * Official API surface only (0.1.7): cordis events (agent/created,
 * agent/pre-step), dsh-llm createUserMessage with a module-merged source
 * kind, schemastery Config. Configuration rides the loader patch — no
 * settings registration needed.
 */
import { statSync, watch as fsWatchSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent' // pulls the cordis Events augmentation (agent/created, agent/pre-step)
import type {} from '@deepseek-ai/dsh-llm/types' // v0.4.0+: map entries merge on the /types module, not the package root (upgrade guide llm-type-map-declarations)
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'

export const name = 'dsh-context-imports'

/** Message source kind registered into the dsh-llm source map (declared on `@deepseek-ai/dsh-llm/types` since the v0.4.0 upgrade guide). */
export interface ContextImportsSource {
  kind: 'context-imports'
  form: 'instructions'
}

/**
 * Source for the wake turn of live mode (`inject+wake`). Deliberately NOT
 * `context-imports`: the pre-step `inBatch` guard skips a step whose batch
 * already carries one of our injection messages, and the whole point of the
 * wake turn is for the NEXT gate evaluation to inject the changed files.
 *
 * `form: 'notice'` + `summary` is the host's own vocabulary for "a one-off
 * account of something that just happened, shown without expanding" (dsh-llm
 * ContextForm): the conversation view renders the summary as the wake reason.
 * The old invented `form: 'wake'` is not in that vocabulary, so the
 * conversation view showed the wake opaquely and the reason was only visible
 * on the trajectory page (known limitation C2).
 */
export interface ContextImportsWakeSource {
  kind: 'context-imports-wake'
  /** Host ContextForm value: a one-off account that supersedes nothing. */
  form: 'notice'
  /** One-line account of the wake, bounded by the host's notice rule. */
  summary: string
}

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'context-imports': ContextImportsSource
    'context-imports-wake': ContextImportsWakeSource
  }
}

const SOURCES = ['startup', 'resume', 'clear', 'compact'] as const

/**
 * The host's bound for one `notice` summary (dsh-llm CONTEXT_SUMMARY_MAX_CHARS).
 * Mirrored locally instead of imported: the export is present from 0.3.0-rc.1
 * on, but engines.dsh only promises >=0.2.0, and a missing named export is an
 * ESM link-time failure for the whole plugin — not worth the risk for three
 * lines. Same rule as the host's boundContextSummary: ellipsize at the bound.
 */
const NOTICE_SUMMARY_MAX_CHARS = 120

/** Bound one summary with the host's ellipsis rule. */
function boundNoticeSummary(summary: string): string {
  return summary.length <= NOTICE_SUMMARY_MAX_CHARS
    ? summary
    : `${summary.slice(0, NOTICE_SUMMARY_MAX_CHARS - 1)}…`
}

export interface Config {
  /** Extra files to inject (relative to session cwd, or absolute). */
  files: string[]
  /** Scan instruction files for `@path` imports and expand them recursively. */
  scanImports: boolean
  /** Instruction file candidates to scan (content NOT re-injected: the stock agent-instructions plugin owns them). */
  instructionFiles: string[]
  /**
   * Expand the imports of every instruction file the HOST has loaded — not
   * only the ones next to the session cwd. The host loads a project's
   * AGENTS.md mid-session once the agent touches files under it, and that
   * file's `@import` targets would otherwise never reach the model.
   */
  expandLoadedInstructions: boolean
  /** Maximum @import recursion depth. */
  maxDepth: number
  /** Per-file byte cap. */
  maxFileBytes: number
  /** Total injection byte cap. */
  maxTotalBytes: number
  /** Session-start sources that trigger injection. */
  injectOn: string[]
  /**
   * Live mode for watched files. `off` (default) behaves exactly like 0.3.1;
   * `inject` re-injects changed files on the next interaction; `inject+wake`
   * additionally wakes an idle agent right away via `agent.followup`.
   */
  liveMode: 'off' | 'inject' | 'inject+wake'
  /** Which sessions a file change may wake. `active` = only the session that ran a step last. */
  wakeScope: 'all' | 'active'
  /** Debounce window for file-change events (editors often fire twice). */
  watchDebounceMs: number
  /** Minimum interval between re-injections of the same file (churn throttle). */
  minReinjectIntervalMs: number
  /** Custom wrapper template with {{content}} placeholder; empty = locale default. */
  template: string
  /** Auto-written by the client half: the browser-resolved UI language. Lets the host follow the UI locale when the user has no explicit locale preference. */
  detectedLocale: string
}

export const Config = z.object({
  // Every field is `.volatile()` (settings-page mount, iron rule 3).
  // Volatile fields arrive from cordis as a LIVE REFERENCE object
  // ({ get(), write() } protocol from cosmokit) - normalizeConfig unwraps
  // each field with .get() before use, so patch values, schema defaults and
  // live runtime updates all flow through (verified 0.2.1-rc.5/0.2.2-rc.1).
  files: z.array(z.string()).default([]).volatile(),
  scanImports: z.boolean().default(true).volatile(),
  instructionFiles: z.array(z.string()).default(['AGENTS.md', 'CLAUDE.md']).volatile(),
  expandLoadedInstructions: z.boolean().default(true).volatile(),
  maxDepth: z.number().default(3).volatile(),
  maxFileBytes: z.number().default(64 * 1024).volatile(),
  maxTotalBytes: z.number().default(128 * 1024).volatile(),
  injectOn: z.array(z.string()).default([...SOURCES]).volatile(),
  liveMode: z.string().default('off').volatile(),
  wakeScope: z.string().default('all').volatile(),
  watchDebounceMs: z.number().default(30_000).volatile(),
  minReinjectIntervalMs: z.number().default(300_000).volatile(),
  template: z.string().default('').volatile(),
  detectedLocale: z.string().default('').volatile(),
})

/* ------------------------------------------------------------------ *
 * Locale status words (model-facing). No intro prose: the
 * <system-reminder> wrapper and <file path> tags carry the structure;
 * only the truncation/missing/omitted status lines are localized.
 * ------------------------------------------------------------------ */

interface Wrapper {
  truncated: string
  missing: string
  omitted: string
  outside: string
  ignored: string
  spaced: string
  depthLimit: string
  encoding: string
  wakeChanged: string
  wakeDeleted: string
  /** Whole wake sentence for changed files; `{files}` is the joined list. */
  wakeChangedText: string
  /** Whole wake sentence for files that no longer exist; `{files}` is the joined list. */
  wakeDeletedText: string
}

const WRAPPERS: Record<string, Wrapper> = {
  en: {
    truncated: 'truncated at',
    missing: 'referenced but not found',
    omitted: 'omitted: total byte budget reached',
    ignored: 'ignored: reference without a file extension',
    spaced: 'ignored: path contains a space - quote it as @"path with space/file.md"',
    depthLimit: 'not expanded: import depth limit reached',
    encoding: 'ignored: not UTF-8 text, cannot decode',
    wakeChanged: 'referenced file(s) changed on disk',
    wakeDeleted: 'referenced file(s) no longer exist',
    wakeChangedText: '[dsh-context-imports] These referenced files changed on disk: {files}. Their latest content is injected in this turn. Where an earlier copy of the same file is still in the context, this copy supersedes it: use the newest version.',
    wakeDeletedText: '[dsh-context-imports] These referenced files no longer exist, so they could not be injected this turn: {files}.',
    outside: 'referenced but outside the workspace, refused',
  },
  zh: {
    truncated: '已截断于',
    missing: '被引用但文件不存在',
    omitted: '已省略：超出总字节预算',
    ignored: '已忽略：引用没有文件扩展名',
    spaced: '已忽略：路径含空格，请用引号写成 @"含 空格/文件.md"',
    depthLimit: '未展开：已达导入递归深度上限',
    encoding: '已忽略：不是 UTF-8 文本，无法解码',
    wakeChanged: '被引用的文件在磁盘上发生了变化',
    wakeDeleted: '被引用的文件已不存在',
    wakeChangedText: '[dsh-context-imports] 这些被引用的文件在磁盘上发生了变化：{files}。最新内容已在本轮注入。如果上下文里还留有同一文件的旧版本，以本轮这份为准。',
    wakeDeletedText: '[dsh-context-imports] 这些被引用的文件已不存在，本轮无法注入：{files}。',
    outside: '被引用但在工作区之外，已拒绝',
  },
  ja: {
    truncated: 'バイト数で切り詰め:',
    missing: '参照されていますが見つかりません',
    omitted: '省略: 合計バイト予算に達しました',
    ignored: '参照にファイル拡張子が 없어無視しました',
    spaced: '無視しました：パスに空白があります。@"空白 を含む/ファイル.md" のように引用符で囲んでください',
    depthLimit: '展開しませんでした：インポートの再帰深度の上限に達しました',
    encoding: '無視しました：UTF-8 テキストではないためデコードできません',
    wakeChanged: '参照されているファイルがディスク上で変化しました',
    wakeDeleted: '参照されているファイルが存在しません',
    wakeChangedText: '[dsh-context-imports] 参照している次のファイルがディスク上で変化しました：{files}。最新の内容をこのターンで注入しました。コンテキストに同じファイルの古いコピーが残っている場合は、このターンのものを優先してください。',
    wakeDeletedText: '[dsh-context-imports] 参照している次のファイルが存在しないため、このターンでは注入できませんでした：{files}。',
    outside: '参照先がワークスペース外のため拒否されました',
  },
  fr: {
    truncated: 'tronqué à',
    missing: 'référencé mais introuvable',
    omitted: 'omis : budget total d’octets atteint',
    ignored: 'ignoré : référence sans extension de fichier',
    spaced: 'ignoré : le chemin contient un espace — mettez-le entre guillemets : @"chemin avec espace/fichier.md"',
    depthLimit: 'non développé : limite de profondeur d\'import atteinte',
    encoding: 'ignoré : texte non UTF-8, décodage impossible',
    wakeChanged: 'fichier(s) référencé(s) modifié(s) sur le disque',
    wakeDeleted: 'fichier(s) référencé(s) introuvables',
    wakeChangedText: '[dsh-context-imports] Ces fichiers référencés ont changé sur le disque : {files}. Leur contenu à jour est injecté dans ce tour. Si une ancienne copie du même fichier est encore dans le contexte, celle-ci la remplace : utilisez la version la plus récente.',
    wakeDeletedText: '[dsh-context-imports] Ces fichiers référencés n\'existent plus et n\'ont donc pas pu être injectés dans ce tour : {files}.',
    outside: 'référencé mais hors de l’espace de travail, refusé',
  },
  ru: {
    truncated: 'обрезано на',
    missing: 'указан, но не найден',
    omitted: 'пропущено: достигнут общий лимит байт',
    ignored: 'проигнорировано: ссылка без расширения файла',
    spaced: 'проигнорировано: в пути есть пробел — заключите его в кавычки: @"путь с пробелом/файл.md"',
    depthLimit: 'не развёрнуто: достигнут предел глубины импорта',
    encoding: 'проигнорировано: не UTF-8 текст, декодирование невозможно',
    wakeChanged: 'файл(ы) по ссылке изменились на диске',
    wakeDeleted: 'файл(ы) по ссылке больше не существуют',
    wakeChangedText: '[dsh-context-imports] Эти указанные файлы изменились на диске: {files}. Их актуальное содержимое внедрено в этот ход. Если в контексте осталась старая копия того же файла, эта копия её заменяет: используйте последнюю версию.',
    wakeDeletedText: '[dsh-context-imports] Эти указанные файлы больше не существуют, поэтому в этом ходе их не удалось внедрить: {files}.',
    outside: 'указан вне рабочей области, отказано',
  },
  ko: {
    truncated: '다음 바이트에서 잘림:',
    missing: '참조되었지만 찾을 수 없음',
    omitted: '생략됨: 전체 바이트 예산 도달',
    ignored: '무시됨: 파일 확장자가 없는 참조',
    spaced: '무시됨: 경로에 공백이 있습니다 — @"공백 있는 경로/파일.md"처럼 따옴표로 묶으세요',
    depthLimit: '펼치지 않음: 가져오기 재귀 깊이 한도에 도달했습니다',
    encoding: '무시됨: UTF-8 텍스트가 아니어서 디코딩할 수 없습니다',
    wakeChanged: '참조된 파일이 디스크에서 변경되었습니다',
    wakeDeleted: '참조된 파일이 더 이상 존재하지 않습니다',
    wakeChangedText: '[dsh-context-imports] 참조된 이 파일들이 디스크에서 변경되었습니다: {files}. 최신 내용이 이 턴에 주입되었습니다. 컨텍스트에 같은 파일의 이전 사본이 아직 있다면 이 턴의 사본이 우선합니다: 최신 버전을 사용하세요.',
    wakeDeletedText: '[dsh-context-imports] 참조된 이 파일들이 더 이상 존재하지 않아 이 턴에 주입할 수 없었습니다: {files}.',
    outside: '참조된 파일이 작업 공간 밖에 있어 거부됨',
  },
}

function wrapperFor(locale: string | undefined): Wrapper {
  return (locale && WRAPPERS[locale]) || WRAPPERS.en
}

/* ------------------------------------------------------------------ *
 * Import scanning
 * ------------------------------------------------------------------ */

/**
 * `@path` tokens: start of line (optionally bulleted) or inline after
 * whitespace or punctuation. Requires a file extension. Unicode-aware so CJK
 * path segments match, and the leading class includes Unicode punctuation so
 * a reference after a full-width colon ("详见：@docs/x.md") is recognised.
 */
const IMPORT_RE = /(?:^|[\s>(\p{P}])@((?:[\p{L}\p{N}._\-~]+[\/\\])*[\p{L}\p{N}._\-~]+\.[A-Za-z0-9]+)/gmu

/**
 * Quoted references: `@"我的 文档/说明.md"` / `@'my dir/file.md'`.
 *
 * A path with spaces cannot be recognised by the plain scanner (the path
 * class stops at the space), so the quoted form is the supported way to
 * reference such a file. Without it, a Windows project folder like
 * "我的文档" would be silently dropped.
 */
const IMPORT_QUOTED_RE = /(?:^|[\s>(\p{P}])@(["'])([^"'\n]+?)\1/gmu

/**
 * References that look like a path but carry no extension: the scanner above
 * ignores them, which would leave the user with no signal at all for e.g.
 * `@../../Windows/System32/drivers/etc/hosts`. These are reported as ignored
 * so a traversal attempt is never silently swallowed.
 */
const IMPORT_NO_EXT_RE = /(?:^|[\s>(\p{P}])@((?:[\p{L}\p{N}._\-~]+[\/\\])*[\p{L}\p{N}._\-~]*[^\s\p{P}]*)/gmu

/**
 * A reference whose path contains a space but is not quoted: the plain
 * scanner stops at the space, so nothing would be injected and nothing
 * would be reported. This pattern detects the shape so the reference can
 * be reported as ignored (with a hint about the quoted form).
 *
 * The separator must be a real space or tab and never a line break: with
 * `\s` here, two references on consecutive lines ("@a.md\n@b.md") were
 * read as ONE spaced path, and the first line was wrongly reported as
 * "path contains a space" on every round.
 */
const IMPORT_SPACED_RE = /(?:^|[\s>(\p{P}])@([^\s"'\n]+[ \t][^\s"'\n]*?\.[A-Za-z0-9]+)/gmu

/**
 * Decode a buffer as text.
 *
 * UTF-8 first; when the result contains replacement characters (the classic
 * sign of a GBK/ANSI file read as UTF-8), fall back to GB18030 - the usual
 * encoding of Chinese Windows files. When neither works, report it instead of
 * injecting mojibake.
 */
function decodeText(raw: Buffer): { text: string; encoding: 'utf8' | 'gb18030' | 'undecodable' } {
  try {
    const strict = new TextDecoder('utf-8', { fatal: true }).decode(raw)
    return { text: strict, encoding: 'utf8' }
  } catch {
    /* not valid UTF-8 */
  }
  try {
    const gb = new TextDecoder('gb18030', { fatal: false }).decode(raw)
    if (!gb.includes('\uFFFD')) return { text: gb, encoding: 'gb18030' }
  } catch {
    /* decoder unavailable */
  }
  return { text: raw.toString('utf8'), encoding: 'undecodable' }
}

function stripCodeFences(text: string): string {
  return text.replace(/^(`{3,}|~{3,})[\s\S]*?^\1/gm, '')
}

/** Editors round-trip a UTF-8 BOM; strip it so block dedup keys stay stable. */
function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

function findImports(text: string): string[] {
  const clean = stripCodeFences(text)
  const out: string[] = []
  // Quoted references first, and their span is removed from the text so the
  // plain scanner cannot pick up the tail of a quoted path as a second
  // reference.
  const quotedSpans: Array<[number, number]> = []
  for (const match of clean.matchAll(IMPORT_QUOTED_RE)) {
    // The regex has no capturing group for the leading class, so the quote
    // mark is match[1] and the path is match[2].
    const p = match[2].trim()
    if (p.length === 0 || p.includes('://')) continue
    out.push(p)
    quotedSpans.push([match.index ?? 0, (match.index ?? 0) + match[0].length])
  }
  const withoutQuoted = maskSpans(clean, quotedSpans)
  for (const match of withoutQuoted.matchAll(IMPORT_RE)) {
    const p = match[1]
    if (p.includes('://')) continue
    out.push(p)
  }
  return out
}

/** Blank out the given spans so later regex passes skip them. */
function maskSpans(text: string, spans: Array<[number, number]>): string {
  if (spans.length === 0) return text
  const chars = [...text]
  for (const [start, end] of spans) {
    for (let i = start; i < end && i < chars.length; i++) chars[i] = ' '
  }
  return chars.join('')
}

/**
 * Unquoted references whose path contains a space. The plain scanner stops at
 * the space, so these would vanish without a trace - the user would only
 * notice a missing file. They are reported so the plugin can say why.
 */
function findSpacedRefs(text: string): string[] {
  const clean = stripCodeFences(text)
  const out: string[] = []
  const quotedSpans: Array<[number, number]> = []
  for (const match of clean.matchAll(IMPORT_QUOTED_RE)) {
    quotedSpans.push([match.index ?? 0, (match.index ?? 0) + match[0].length])
  }
  const masked = maskSpans(clean, quotedSpans)
  for (const match of masked.matchAll(IMPORT_SPACED_RE)) {
    const p = match[1].trim()
    if (p.length === 0 || p.includes('://')) continue
    out.push(p)
  }
  return out
}

/**
 * Path-looking references without a file extension. They never match the
 * scanner, so they are collected separately and reported as ignored instead
 * of disappearing without a trace.
 */
function findExtensionlessRefs(text: string): string[] {
  const clean = stripCodeFences(text)
  const out: string[] = []
  for (const match of clean.matchAll(IMPORT_NO_EXT_RE)) {
    const p = match[1]
    if (p.length === 0) continue
    if (p.includes('://')) continue
    // A trailing dot or a word with no path shape is not a path reference.
    if (!/[\/]/.test(p) && !/\.[A-Za-z0-9]/.test(p)) continue
    if (/\.[A-Za-z0-9]+$/.test(p)) continue
    out.push(p)
  }
  return out
}

interface QueueItem {
  abs: string
  rel: string
  depth: number
  /** Instruction files are scanned for imports but their content is not re-injected. */
  scanOnly: boolean
}

/** One instruction file the host has loaded, with its absolute path. */
interface LoadedInstruction {
  abs: string
  /** Path as the host displays it (project-root relative). */
  rel: string
}

interface Bundle {
  /** Rendered blocks, ready to be wrapped. */
  blocks: string[]
  /** Absolute paths of the files actually injected this round (watch list source). */
  filePaths: string[]
  /** Absolute path (lower-cased) -> the label used in the injection block. */
  fileLabels: Map<string, string>
  fileCount: number
  missingCount: number
  omittedCount: number
}

async function collectBundle(
  cfg: Config,
  cwd: string,
  extraInstructions: LoadedInstruction[],
  already: Set<string>,
  wrapper: Wrapper,
): Promise<Bundle> {
  const seen = new Set<string>()
  const queue: QueueItem[] = []
  const blocks: string[] = []
  const filePaths: string[] = []
  const fileLabels = new Map<string, string>()
  let fileCount = 0
  let missingCount = 0
  let omittedCount = 0
  let total = 0
  // Workspace fence: every @-imported file must stay under the session cwd.
  // Explicit config (`files`) is trusted and exempt; anything discovered by
  // scanning (nested imports) is fenced, so a hostile instruction file
  // cannot pull arbitrary machine files (e.g. ~/.dsh/.credentials.yaml)
  // into the model's context.
  const fence = resolve(cwd).toLowerCase()

  const enqueue = (abs: string, rel: string, depth: number, scanOnly: boolean) => {
    const key = abs.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    if (!scanOnly && !isAbsolute(rel)) {
      const relToCwd = relative(resolve(cwd), abs)
      if (relToCwd.startsWith('..') || isAbsolute(relToCwd)) {
        // Outside the workspace: refuse to read, leave a visible note so the
        // user knows why nothing appeared instead of a silent skip.
        const note = `[${wrapper.outside}] ${rel}`
        if (!already.has(note)) {
          blocks.push(note)
        }
        return
      }
    }
    queue.push({ abs, rel, depth, scanOnly })
  }

  for (const f of cfg.files) {
    if (!f.trim()) continue
    enqueue(isAbsolute(f) ? f : resolve(cwd, f), f, 0, false)
  }
  if (cfg.scanImports) {
    // The cwd-level candidates keep the plugin working when the host has not
    // published any instruction scope (and after a compaction replaced the
    // host's own instruction messages).
    for (const f of cfg.instructionFiles) {
      enqueue(resolve(cwd, f), f, 0, true)
    }
    // Instruction files the HOST loaded — including a project's AGENTS.md
    // spliced in mid-session because the agent touched files under it.
    for (const instruction of extraInstructions) {
      enqueue(instruction.abs, instruction.rel, 0, true)
    }
  }

  while (queue.length > 0) {
    const item = queue.shift()!
    let raw: Buffer
    try {
      raw = await readFile(item.abs)
    } catch {
      if (!item.scanOnly) {
        const note = `[${wrapper.missing}] ${item.rel}`
        if (!already.has(note)) {
          blocks.push(note)
          missingCount++
        }
      }
      continue
    }
    // Decide the encoding on the WHOLE file, before any truncation: a byte
    // cap can cut a multi-byte character in half and produce a replacement
    // character even in a perfectly valid UTF-8 file, and that must not be
    // mistaken for "this file is not UTF-8".
    const decoded = decodeText(raw)
    if (decoded.encoding === 'undecodable') {
      if (!item.scanOnly) {
        const note = `[${wrapper.encoding}] ${item.rel}`
        if (!already.has(note) && !blocks.includes(note)) blocks.push(note)
      }
      continue
    }
    // Re-encode to the detected encoding so byte-based limits and budgets
    // keep operating on the file's real bytes rather than on UTF-8 length.
    const full = Buffer.from(decoded.text, 'utf8')
    let truncatedAt: number | undefined
    if (full.byteLength > cfg.maxFileBytes) {
      truncatedAt = cfg.maxFileBytes
      raw = full.subarray(0, cfg.maxFileBytes)
    } else {
      raw = full
    }
    const text = stripBom(raw.toString('utf8'))

    // Scan for nested imports FIRST, on the UNTRUNCATED text: a byte cap that
    // eats the tail of an AGENTS.md would silently drop its trailing @imports.
    // We read the tail separately for scanning so imports survive truncation
    // of the injected content.
    let scanText = text
    if (truncatedAt !== undefined) {
      try {
        const full = await readFile(item.abs, 'utf8')
        scanText = stripBom(full)
      } catch {
        /* already have the truncated text */
      }
    }

    // Scan for nested imports first (content or scan-only alike).
    if (item.depth < cfg.maxDepth) {
      for (const imp of findImports(scanText)) {
        const abs = isAbsolute(imp) ? imp : resolve(dirname(item.abs), imp)
        enqueue(abs, imp, item.depth + 1, false)
      }
    } else {
      // The chain continues past the depth limit: say so, otherwise the
      // reader finds an @reference in the injected text that was never
      // expanded and assumes the plugin is broken.
      for (const imp of findImports(scanText)) {
        const note = `[${wrapper.depthLimit} ${cfg.maxDepth}] ${imp}`
        if (!already.has(note) && !blocks.includes(note)) blocks.push(note)
      }
    }
    // A path-looking reference without an extension never matches the
    // scanner. Report it, so a reference like @../../etc/hosts is visibly
    // ignored rather than silently dropped.
    for (const ref of findExtensionlessRefs(scanText)) {
      const note = `[${wrapper.ignored}] ${ref}`
      if (!already.has(note) && !blocks.includes(note)) blocks.push(note)
    }
    // A path with a space that is not quoted would silently vanish: report
    // it with the quoted form the user should use.
    for (const ref of findSpacedRefs(scanText)) {
      const note = `[${wrapper.spaced}] ${ref}`
      if (!already.has(note) && !blocks.includes(note)) blocks.push(note)
    }

    if (item.scanOnly) continue
    const truncation = truncatedAt !== undefined ? `\n[${wrapper.truncated} ${truncatedAt} bytes]` : ''
    const block = `<file path="${item.rel}">\n${text}${truncation}\n</file>`
    // Already in the model's context (previous step, previous process, or an
    // earlier incremental injection): never send it twice.
    if (already.has(block)) continue
    if (total + raw.byteLength > cfg.maxTotalBytes) {
      const note = `[${wrapper.omitted}] ${item.rel}`
      if (!already.has(note)) {
        blocks.push(note)
        omittedCount++
      }
      continue
    }
    total += raw.byteLength
    blocks.push(block)
    filePaths.push(item.abs)
    fileLabels.set(item.abs.toLowerCase(), item.rel)
    fileCount++
  }

  return { blocks, filePaths, fileLabels, fileCount, missingCount, omittedCount }
}

/* ------------------------------------------------------------------ *
 * Rendering
 * ------------------------------------------------------------------ */

function renderBundle(cfg: Config, bundle: Bundle): string | undefined {
  if (bundle.blocks.length === 0) return undefined
  const content = bundle.blocks.join('\n\n')

  const template = cfg.template.trim()
  if (template.length > 0) {
    const body = template.includes('{{content}}') ? template.replaceAll('{{content}}', content) : `${template}\n\n${content}`
    return `<system-reminder>\n${body}\n</system-reminder>`
  }
  return `<system-reminder>\n${content}\n</system-reminder>`
}

/* ------------------------------------------------------------------ *
 * Plugin entry
 * ------------------------------------------------------------------ */

interface SessionLike {
  header?: { cwd?: string }
  surface?: { nodes: ArrayLike<number> }
  /**
   * The host's non-deprecated event reader (Session.readEvents): an async
   * range read whose range is captured when the call starts. Present from
   * DSH 0.3.0 on, and the ONLY reader used when the host has it.
   */
  readEvents?(fromSeq?: number, toSeqExclusive?: number): Promise<readonly SurfaceEvent[]>
  /**
   * The legacy synchronous per-seq reader. The host marks it @deprecated
   * ("new calls prohibited"), but DSH 0.2.x — still inside our declared
   * `engines.dsh >= 0.2.0` range — has NO readEvents at all (it arrived in
   * 0.3.0), so on those hosts this is the only way to read the surface.
   * It is therefore called ONLY when readEvents is absent: on 0.3.0+/0.4
   * hosts the deprecated call never happens.
   */
  eventAt?(seq: number): SurfaceEvent | undefined
}

interface SurfaceEvent {
  type?: string
  /** Event sequence number within the session log (SessionEvent.seq). */
  seq?: number
  data?: { source?: unknown; content?: unknown }
}

/**
 * The seq range covering one surface node list, or undefined for an empty
 * list. readEvents takes a half-open range, so the end is exclusive.
 */
function nodeRange(seqs: number[]): { from: number; to: number } | undefined {
  if (seqs.length === 0) return undefined
  let from = seqs[0]
  let to = seqs[0]
  for (const s of seqs) {
    if (s < from) from = s
    if (s > to) to = s
  }
  return { from, to: to + 1 }
}

/**
 * The events the session surface still shows, or undefined when the surface
 * cannot be read at all.
 *
 * Reader selection (DSH 0.2.0 → 0.4.x):
 *   - readEvents (0.3.0+): one async batch read of the node range, then the
 *     node-membership filter. The only reader used on modern hosts, so the
 *     deprecated per-seq call never happens there.
 *   - eventAt (0.2.x): those hosts have no readEvents, so fall back to the
 *     pre-0.3 read shape — one eventAt per surface node. The event is read BY
 *     its node seq, so it sits on the surface by construction and needs no
 *     membership filter (same semantics as the 0.2.x-only code path).
 *   - neither: the surface is unreadable → undefined, and the caller falls
 *     back to the process ledger (tri-state 'unknown').
 */
async function readSurfaceEvents(session: SessionLike, seqs: number[]): Promise<SurfaceEvent[] | undefined> {
  const readEvents = session.readEvents
  if (readEvents) {
    const range = nodeRange(seqs)
    if (range === undefined) return []
    // One batch read for the whole node range. The node list is taken in the
    // same synchronous block as the readEvents call, and readEvents captures
    // its range when the call starts, so the two cannot drift apart. Only the
    // events the surface still shows are kept: a user/message event compacted
    // out of the surface must not count (iron rule 5 — the surface decides).
    const nodeSeqs = new Set(seqs)
    const events = await readEvents.call(session, range.from, range.to)
    const out: SurfaceEvent[] = []
    for (const event of events) {
      if (event?.type !== 'user/message') continue
      if (event.seq === undefined || !nodeSeqs.has(event.seq)) continue
      out.push(event)
    }
    return out
  }
  const eventAt = session.eventAt
  if (eventAt) {
    // Legacy host (0.2.x): one read per surface node. Reading BY the node
    // seq proves membership — no second filter needed.
    const out: SurfaceEvent[] = []
    for (const seq of seqs) {
      const event = eventAt.call(session, seq) as SurfaceEvent | undefined
      if (event?.type === 'user/message') out.push(event)
    }
    return out
  }
  return undefined
}

/** Every user/message event currently visible on the session surface. */
async function surfaceUserMessages(session: SessionLike): Promise<SurfaceEvent[]> {
  try {
    const nodes = session.surface?.nodes
    if (!nodes) return []
    const events = await readSurfaceEvents(session, Array.from(nodes))
    return events ?? []
  } catch {
    return []
  }
}

/** Concatenated text of one message event. */
function messageText(event: SurfaceEvent): string {
  const content = event.data?.content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const part of content) {
    if (part && typeof part === 'object' && (part as { type?: string }).type === 'text') {
      const text = (part as { text?: unknown }).text
      if (typeof text === 'string') parts.push(text)
    }
  }
  return parts.join('\n')
}

/* ------------------------------------------------------------------ *
 * Instruction files the host has loaded
 *
 * The host publishes the facts we need in its own `agent-instructions`
 * messages: every change carries a scope key `<dir>\u0000<file>` (the
 * directory is relative to the project root; `user-global` and
 * `agents-global` name the two shared instruction roots), and the
 * baseline message carries the project root. The host loads a project's
 * AGENTS.md mid-session once the agent touches files under it, so this
 * set grows while the session runs — expanding the imports of every
 * file in it is what keeps a project-scoped `@import` reachable.
 * ------------------------------------------------------------------ */

const USER_GLOBAL_SCOPE = 'user-global'
const AGENTS_GLOBAL_SCOPE = 'agents-global'

/** Root of one of the host's two shared instruction directories. */
function userGlobalRoot(scope: string): string {
  if (scope === USER_GLOBAL_SCOPE) {
    return resolve(process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'))
  }
  return resolve(process.env.DSH_AGENTS_HOME?.trim() || join(homedir(), '.agents'))
}

async function collectLoadedInstructions(
  session: SessionLike,
  cwd: string,
  batch: readonly unknown[] = [],
  inbox: readonly unknown[] = [],
): Promise<LoadedInstruction[]> {
  let projectRootRel = ''
  const scopes = new Map<string, { dir: string; candidate: string }>()
  const absorb = (source: unknown): void => {
    if (typeof source !== 'object' || source === null) return
    const s = source as {
      kind?: string
      baselineIdentity?: string
      changes?: { scope?: string }[]
    }
    if (s.kind !== 'agent-instructions') return
    if (typeof s.baselineIdentity === 'string') {
      try {
        const identity = JSON.parse(s.baselineIdentity) as { projectRoot?: string }
        if (typeof identity.projectRoot === 'string') projectRootRel = identity.projectRoot
      } catch {
        // malformed identity: keep the previous one
      }
    }
    for (const change of s.changes ?? []) {
      const scope = change?.scope
      if (typeof scope !== 'string') continue
      const separator = scope.indexOf('\u0000')
      if (separator < 0) continue
      scopes.set(scope, {
        dir: scope.slice(0, separator),
        candidate: scope.slice(separator + 1),
      })
    }
  }

  // The host composes a newly loaded instruction file into the CURRENT step's
  // message batch; the durable surface only catches up after that step ends.
  // The host parks the fresh message in the AGENT's inbox until it splices it
  // in, so the inbox is the earliest place the new scope is visible — read
  // all three: inbox (just loaded), batch (this step), surface (earlier).
  for (const message of inbox) {
    absorb((message as { source?: unknown })?.source)
  }
  for (const message of batch) {
    absorb((message as { source?: unknown })?.source)
  }
  for (const message of await surfaceUserMessages(session)) {
    absorb(message.data?.source)
  }

  const projectRoot = resolve(cwd, projectRootRel === '' ? '.' : projectRootRel)
  const out: LoadedInstruction[] = []
  const seen = new Set<string>()
  for (const { dir, candidate } of scopes.values()) {
    if (!candidate) continue
    const abs =
      dir === USER_GLOBAL_SCOPE || dir === AGENTS_GLOBAL_SCOPE
        ? resolve(userGlobalRoot(dir), candidate)
        : resolve(projectRoot, dir === '.' ? '' : dir, candidate)
    const key = abs.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ abs, rel: relative(projectRoot, abs) })
  }
  return out
}

/* ------------------------------------------------------------------ *
 * Rendered-block bookkeeping
 *
 * A previous injection is the record of what the model already saw. The
 * surface copy of our own messages is that record, so re-deriving the
 * same blocks and comparing them keeps a file from being injected
 * twice — across steps, across processes, and for the incremental
 * injections that follow a mid-session instruction load.
 * ------------------------------------------------------------------ */

const FILE_BLOCK_RE = /<file path="[^"]*">\r?\n[\s\S]*?\r?\n<\/file>/g
const NOTE_LINE_RE = /^\[[^\]\n]+\]\s+\S.*$/gm

function extractRenderedBlocks(text: string): string[] {
  const blocks: string[] = []
  for (const file of text.match(FILE_BLOCK_RE) ?? []) blocks.push(file)
  // Status lines live outside the <file> elements; strip those first so a
  // truncation note inside a block is not mistaken for a standalone line.
  const rest = text.replace(FILE_BLOCK_RE, '\n')
  for (const note of rest.match(NOTE_LINE_RE) ?? []) blocks.push(note.trim())
  return blocks
}

/** Blocks this plugin already injected into the session's visible surface. */
async function injectedBlockKeys(session: SessionLike): Promise<Set<string>> {
  const keys = new Set<string>()
  for (const message of await surfaceUserMessages(session)) {
    if (!isOursSource(message.data?.source)) continue
    for (const block of extractRenderedBlocks(messageText(message))) keys.add(block)
  }
  return keys
}

/**
 * Process-local ledger of injected blocks. Only consulted when the surface
 * cannot answer (unreadable); the surface is authoritative otherwise, so a
 * ledger entry whose block a compaction removed never blocks a re-seed.
 */
const injectedLedger = new WeakMap<object, Set<string>>()

function ledgerBlocks(session: SessionLike): Set<string> {
  return injectedLedger.get(session as object) ?? new Set<string>()
}

function rememberBlocks(session: SessionLike, blocks: string[]): void {
  const key = session as object
  let ledger = injectedLedger.get(key)
  if (ledger === undefined) {
    ledger = new Set<string>()
    injectedLedger.set(key, ledger)
  }
  for (const block of blocks) ledger.add(block)
}

/** True for our own message sources: 0.2.0+ kind plus the legacy 0.1.x shape. */
function isOursSource(src: unknown): boolean {
  if (typeof src !== 'object' || src === null) return false
  const s = src as { kind?: string; plugin?: string }
  return s.kind === 'context-imports' || (s.kind === 'plugin' && s.plugin === name)
}

/**
 * Whether one of our injections is visible on the session's live surface.
 *
 * `decision.messages` in pre-step is only this step's admitted batch — it
 * does NOT contain history, so counting there can never answer "already
 * injected". The durable surface is the right source: an injection visible
 * on it means the model sees it; a block compaction replaced out of the
 * surface no longer counts and re-seeding is allowed again.
 *
 * Tri-state because an unreadable surface must not be confused with an
 * empty one: 'unknown' keeps the process ledger as fallback, 'absent'
 * overrides it.
 */
async function surfaceInjectionState(session: SessionLike): Promise<'visible' | 'absent' | 'unknown'> {
  try {
    const nodes = session.surface?.nodes
    if (!nodes) return 'unknown'
    // Same read shape as surfaceUserMessages: only events still on the
    // surface count toward "already injected". A host with no reader at all
    // (neither readEvents nor the legacy eventAt) leaves the surface
    // unreadable — the ledger decides.
    const events = await readSurfaceEvents(session, Array.from(nodes))
    if (events === undefined) return 'unknown'
    for (const event of events) {
      if (isOursSource(event.data?.source)) return 'visible'
    }
    return 'absent'
  } catch {
    return 'unknown' // unreadable surface: the ledger decides
  }
}

/**
 * Normalize the resolved entry config. Every field is `.volatile()` (required
 * for the settings page to mount), and since DSH 0.2.0-rc.2 the volatile
 * projection NO LONGER fills schema defaults into the entry value — every
 * field can arrive undefined (verified 0.2.0-rc.2: `cfg.files is not
 * iterable` / `entry.injectOn.includes is not a function`). Normalize each
 * field to its declared type with the schema default as fallback.
 */
function normalizeConfig(entry: Config): Config {
  // Volatile fields arrive as { get(), write() } live references (cosmokit
  // protocol). Unwrap before use; plain values pass straight through.
  const unwrap = (v: unknown): unknown =>
    v !== null && typeof v === 'object' && typeof (v as { get?: unknown }).get === 'function'
      ? (v as { get: () => unknown }).get()
      : v
  const e = entry as Partial<Config>
  const strList = (v: unknown, fallback: string[]): string[] => {
    const raw = unwrap(v)
    if (Array.isArray(raw)) return raw.filter((x): x is string => typeof x === 'string')
    if (typeof raw === 'string') return raw.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)
    return fallback
  }
  const bool = (v: unknown, fallback: boolean): boolean =>
    typeof unwrap(v) === 'boolean' ? (unwrap(v) as boolean) : fallback
  const num = (v: unknown, fallback: number): number => {
    const n = unwrap(v)
    return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : fallback
  }
  return {
    files: strList(e.files, []),
    scanImports: bool(e.scanImports, true),
    instructionFiles: strList(e.instructionFiles, ['AGENTS.md', 'CLAUDE.md']),
    expandLoadedInstructions: bool(e.expandLoadedInstructions, true),
    maxDepth: num(e.maxDepth, 3),
    maxFileBytes: num(e.maxFileBytes, 64 * 1024),
    maxTotalBytes: num(e.maxTotalBytes, 128 * 1024),
    injectOn: strList(e.injectOn, [...SOURCES]).filter((s) => (SOURCES as readonly string[]).includes(s)),
    liveMode: (() => {
      const v = unwrap(e.liveMode)
      return v === 'inject' || v === 'inject+wake' || v === 'off' ? v : 'off'
    })(),
    wakeScope: (() => {
      const v = unwrap(e.wakeScope)
      return v === 'active' ? 'active' : 'all'
    })(),
    watchDebounceMs: num(e.watchDebounceMs, 30_000),
    minReinjectIntervalMs: num(e.minReinjectIntervalMs, 300_000),
    template: typeof unwrap(e.template) === 'string' ? (unwrap(e.template) as string) : '',
    detectedLocale: typeof unwrap(e.detectedLocale) === 'string' ? (unwrap(e.detectedLocale) as string) : '',
  }
}

export function apply(ctx: Context, entry: Config): void {
  // 0.1.7+: the loader owns configuration. The entry config IS the resolved
  // value at APPLY time. Measured on the host (2026-11-25): a settings-page
  // save writes the profile patch but does NOT reload this fiber — the new
  // values are picked up only when the fiber re-materializes (instance
  // restart, plugin code reload). Keep this comment truthful: do not promise
  // live effect.
  const cfg = normalizeConfig(entry)

  /**
   * Localized status lines, shared by the injection blocks and the live wake
   * message. The wake message used to be hard-coded English, which stood out
   * in a Chinese session.
   */
  const wrapper = wrapperFor(cfg.detectedLocale || undefined)

  // Which creation scene fired last, per session. `agent/pre-step` has no
  // scene concept, so the `agent/created` listener records it and the
  // pre-step listener consults it against `injectOn`. Sessions WITHOUT any
  // recorded scene (long-lived sessions that never saw a creation event in
  // this process — model switches, sessions created before the plugin
  // activated) default to ALLOWED: they get seeded exactly once.
  const lastScene = new WeakMap<object, string>()

  // --- Live mode state (all strong references cleaned on dispose) ---
  /** session → absolute paths injected into it (lower-cased keys). */
  const sessionFiles = new WeakMap<object, Set<string>>()
  /** absolute path (lower-cased) → last CHANGE-driven wake time (churn throttle). */
  const lastChangeAt = new Map<string, number>()
  /** absolute path (lower-cased) → fs watcher. */
  const watchers = new Map<string, import('node:fs').FSWatcher>()
  /**
   * Live agents that may be woken on a watched-file change, keyed by the
   * SESSION object. A Set of {agent, session} literals dedups by reference,
   * so every `agent/created` (and every re-registration path) pushed a fresh
   * duplicate — turning one file change into N wakes for the same session.
   * The plain Map (session -> agent) is needed for iteration; entries are
   * deleted on agent/disposed so it cannot grow unbounded.
   */
  const wakeTargets = new Map<object, { agent: { session: object; followup?: (message: unknown) => void } }>()

  /**
   * The session that most recently ran a step caused by the USER (not by one
   * of our own wakes). It is the only signal available for "which session is
   * the user actually looking at": the host emits no event when a tab is
   * closed or a session is archived, and the Agent object carries no such
   * flag either (checked against dsh-agent 0.2.2-rc.5).
   *
   * wakeScope=active wakes only this session, so a tab the user closed stops
   * spending tokens in the background.
   */
  let activeSession: object | undefined
  function* wakeTargetEntries(): IterableIterator<[object, { agent: { session: object; followup?: (message: unknown) => void } }]> {
    yield* wakeTargets
  }
  /** absolute path (lower-cased) → sessions that have it injected. */
  const watchersByPath = new Map<string, Set<object>>()
  /** (session,path) -> when the last wake was DELIVERED (millis). */
  const lastWakeAt = new Map<string, number>()
  /** (session,path) -> file fingerprint delivered last time ("mtime:size"). */
  const deliveredFingerprint = new Map<string, string>()
  /** (session,path) -> a change that arrived inside the throttle window. */
  const pendingWake = new Map<string, { abs: string; sessionKey: object }>()
  /** Timer that re-checks coalesced changes once the throttle window opens. */
  let pendingTimer: ReturnType<typeof setTimeout> | undefined
  /**
   * Changes seen in the current debounce window, keyed by absolute path.
   *
   * Every watched file used to own its own debounce timer, so saving three
   * files produced three independent timers and three separate wakes - each
   * one a full extra model turn, and only the first actually injected the
   * new content. One batch timer for the whole fiber turns a burst into a
   * single wake that names every changed file.
   */
  const changeBatch = new Map<string, string>()
  /** Timer that flushes the change batch into one wake per session. */
  let batchTimer: ReturnType<typeof setTimeout> | undefined
  /** absolute path (lower-cased) -> the label used in injection blocks. */
  const pathLabels = new Map<string, string>()
  // Session objects are not stringifiable; identify them for the wake-dedup
  // key with a per-object counter instead (Map order = registration order).
  let wakeSeq = 0
  const wakeIds = new WeakMap<object, number>()
  const wakeTargetsKeyId = (session: object): string => {
    let id = wakeIds.get(session)
    if (id === undefined) {
      id = ++wakeSeq
      wakeIds.set(session, id)
    }
    return String(id)
  }

  const stopWatchIfUnused = (key: string): void => {
    const sessions = watchersByPath.get(key)
    if (sessions === undefined || sessions.size === 0) {
      watchers.get(key)?.close()
      watchers.delete(key)
      watchersByPath.delete(key)
    }
  }

  const ensureWatch = (session: object, abs: string): void => {
    const key = abs.toLowerCase()
    let sessions = watchersByPath.get(key)
    if (sessions === undefined) {
      sessions = new Set()
      watchersByPath.set(key, sessions)
    }
    sessions.add(session)
    if (watchers.has(key)) return
    let watcher: import('node:fs').FSWatcher
    try {
      watcher = fsWatchSync(abs, { persistent: false }, () => {
        // One debounce timer for the whole fiber: a save burst across
        // several files becomes a single wake that lists them all, instead
        // of one wake (one model turn) per file.
        changeBatch.set(abs, abs)
        if (batchTimer !== undefined) clearTimeout(batchTimer)
        batchTimer = setTimeout(() => {
          batchTimer = undefined
          flushChanges()
        }, cfg.watchDebounceMs)
        batchTimer.unref?.()
      })
    } catch {
      // File vanished between listing and watching: not fatal, the next
      // injection round re-reports it as missing.
      return
    }
    watcher.on('error', () => {
      /* watched file deleted/renamed: keep or drop silently */
    })
    watchers.set(key, watcher)
  }

  /** Cheap change fingerprint: mtime + size. */
  const fingerprint = (abs: string): string => {
    try {
      const st = statSync(abs)
      return `${st.mtimeMs}:${st.size}`
    } catch {
      return 'gone'
    }
  }

  /**
   * Send one wake to one session.
   *
   * The wake message carries its own source kind (`context-imports-wake`),
   * so the pre-step inBatch guard cannot mistake the wake turn for an
   * already-injected step; the changed file is injected by the regular gate
   * inside that turn. The source is a host `notice` with a one-line summary,
   * which is what the conversation view renders as the wake reason.
   */
  const deliverWake = (
    wakeKey: string,
    abs: string,
    target: { agent: { session: object; followup?: (message: unknown) => void } },
  ): void => {
    lastWakeAt.set(wakeKey, Date.now())
    deliveredFingerprint.set(wakeKey, fingerprint(abs))
    if (cfg.liveMode !== 'inject+wake') return
    try {
      target.agent.followup?.(
        createUserMessage({
          content: [
            {
              type: 'text',
              text: wakeText([abs]),
            },
          ],
          source: { kind: 'context-imports-wake', form: 'notice', summary: wakeSummary([abs]) },
        }),
      )
    } catch (error) {
      ctx.logger.warn('dsh-context-imports: wake failed: %o', error)
    }
  }

  /** Label of a file as the injection blocks show it (relative to the session). */
  const labelOf = (abs: string): string => pathLabels.get(abs.toLowerCase()) ?? abs

  /**
   * The wake message.
   *
   * It must match reality: a file that disappeared is reported as gone, and
   * a file that changed says its content follows. The old wording claimed
   * "its latest content is injected in this turn" even when nothing was
   * injected, which made the model state things that had not happened.
   */
  const wakeText = (files: string[]): string => {
    const changed = files.filter((f) => fingerprint(f) !== 'gone')
    const gone = files.filter((f) => fingerprint(f) === 'gone')
    const parts: string[] = []
    if (changed.length > 0) {
      parts.push(wrapper.wakeChangedText.replace('{files}', changed.map(labelOf).join(', ')))
    }
    if (gone.length > 0) {
      parts.push(wrapper.wakeDeletedText.replace('{files}', gone.map(labelOf).join(', ')))
    }
    return parts.join(' ')
  }

  /**
   * The one-line reason for a wake, carried as the `form:'notice'` summary so
   * the host conversation view can show WHY the agent woke (known limitation
   * C2). The full localized sentence for the model stays in the message body
   * (wakeText); this is the collapsed one-liner for the user, bounded by the
   * host's notice rule. Reuses the same localized status words and file
   * labels as the injection blocks, so both say the same thing.
   */
  const wakeSummary = (files: string[]): string => {
    const changed = files.filter((f) => fingerprint(f) !== 'gone')
    const gone = files.filter((f) => fingerprint(f) === 'gone')
    const parts: string[] = []
    if (changed.length > 0) {
      parts.push(`${wrapper.wakeChanged}: ${changed.map(labelOf).join(', ')}`)
    }
    if (gone.length > 0) {
      parts.push(`${wrapper.wakeDeleted}: ${gone.map(labelOf).join(', ')}`)
    }
    return boundNoticeSummary(parts.join('; '))
  }

  /**
   * Flush the debounced change batch: one wake per session, listing every
   * changed file that session actually holds.
   */
  const flushChanges = (): void => {
    if (changeBatch.size === 0) return
    const changed = [...changeBatch.values()]
    changeBatch.clear()
    for (const [sessionKey, target] of wakeTargetEntries()) {
      // wakeScope=active: a closed tab cannot be detected, but it is not the
      // session the user stepped in last, so it is not woken.
      if (cfg.wakeScope === 'active' && sessionKey !== activeSession) continue
      const held = sessionFiles.get(sessionKey)
      if (held === undefined) continue
      const mine = changed.filter((abs) => held.has(abs.toLowerCase()))
      if (mine.length === 0) continue
      // Throttle per file; files inside the window wait for the next check.
      const deliverable: string[] = []
      for (const abs of mine) {
        const wakeKey = abs.toLowerCase() + '\u0000' + wakeTargetsKeyId(sessionKey)
        const now = Date.now()
        if (now - (lastWakeAt.get(wakeKey) ?? 0) < cfg.minReinjectIntervalMs) {
          pendingWake.set(wakeKey, { abs, sessionKey })
          schedulePendingCheck()
          continue
        }
        deliverable.push(abs)
      }
      if (deliverable.length === 0) continue
      for (const abs of deliverable) {
        const wakeKey = abs.toLowerCase() + '\u0000' + wakeTargetsKeyId(sessionKey)
        lastWakeAt.set(wakeKey, Date.now())
        deliveredFingerprint.set(wakeKey, fingerprint(abs))
      }
      if (cfg.liveMode !== 'inject+wake') continue
      try {
        target.agent.followup?.(
          createUserMessage({
            content: [{ type: 'text', text: wakeText(deliverable) }],
            source: { kind: 'context-imports-wake', form: 'notice', summary: wakeSummary(deliverable) },
          }),
        )
      } catch (error) {
        ctx.logger.warn('dsh-context-imports: wake failed: %o', error)
      }
    }
  }

  /**
   * Deliver coalesced changes as soon as THEIR throttle window opens.
   *
   * A change is delivered only when the file still differs from what this
   * session was last given, so a burst that ends where it started costs
   * nothing - and the LAST edit of a burst is never lost.
   *
   * The wait is "until the earliest pending window opens", not "a full
   * throttle from now". The window is measured from the last DELIVERY, which
   * is already partly in the past when a change is queued; waiting a full
   * throttle from the queue time delivered late changes up to a whole
   * throttle after the window had opened (seen on a real host as a wake
   * arriving about four minutes late). Changes whose window has not opened
   * yet stay queued and are rescheduled.
   */
  const schedulePendingCheck = (): void => {
    if (pendingTimer !== undefined) return
    // The earliest moment any pending change may be delivered.
    let opensAt = Number.POSITIVE_INFINITY
    for (const [wakeKey] of pendingWake) {
      const at = (lastWakeAt.get(wakeKey) ?? 0) + cfg.minReinjectIntervalMs
      if (at < opensAt) opensAt = at
    }
    if (!Number.isFinite(opensAt)) return
    const delay = Math.max(0, opensAt - Date.now())
    pendingTimer = setTimeout(() => {
      pendingTimer = undefined
      const now = Date.now()
      const due: Array<[string, { abs: string; sessionKey: object }]> = []
      for (const [wakeKey, pending] of pendingWake) {
        if (now - (lastWakeAt.get(wakeKey) ?? 0) >= cfg.minReinjectIntervalMs) due.push([wakeKey, pending])
      }
      for (const [wakeKey, pending] of due) {
        pendingWake.delete(wakeKey)
        const target = wakeTargets.get(pending.sessionKey)
        if (target === undefined) continue
        if (fingerprint(pending.abs) === deliveredFingerprint.get(wakeKey)) continue
        deliverWake(wakeKey, pending.abs, target)
      }
      // Anything still inside its window is retried when that window opens.
      if (pendingWake.size > 0) schedulePendingCheck()
    }, delay)
    pendingTimer.unref?.()
  }

  const onMaybeChanged = (abs: string): void => {
    if (cfg.liveMode === 'off') return
    const key = abs.toLowerCase()
    const now = Date.now()
    for (const [sessionKey, target] of wakeTargetEntries()) {
      if (cfg.wakeScope === 'active' && sessionKey !== activeSession) continue
      if (!sessionFiles.get(sessionKey)?.has(key)) continue
      const wakeKey = key + '\u0000' + wakeTargetsKeyId(sessionKey)
      // Churn throttle: keyed on the last DELIVERY, not on the last change.
      // A change inside the window is remembered and coalesced into the next
      // delivery, so the final edit of a burst still reaches every session.
      if (now - (lastWakeAt.get(wakeKey) ?? 0) < cfg.minReinjectIntervalMs) {
        pendingWake.set(wakeKey, { abs, sessionKey })
        schedulePendingCheck()
        continue
      }
      deliverWake(wakeKey, abs, target)
    }
  }

  // Watcher lifecycle: closed when this fiber unloads (patch edit, plugin
  // disable, host shutdown).
  ctx.effect(() => {
    return () => {
      for (const watcher of watchers.values()) watcher.close()
      watchers.clear()
      watchersByPath.clear()
      wakeTargets.clear()

    }
  }, 'dsh-context-imports: live watchers')

  ctx.on('agent/created', (payload): undefined => {
    const scene = SOURCES.includes(payload.source as (typeof SOURCES)[number]) ? payload.source : undefined
    if (scene === undefined) return undefined
    // Belt and braces: if a compact scene ever fires, drop the ledger so the
    // surface scan alone decides whether a re-seed is due. In-place
    // compaction (the 0.2.0 /compact path) never re-announces the agent, so
    // the pre-step gate treats a surface-absent ledger entry as stale anyway.
    if (scene === 'compact') injectedLedger.delete(payload.agent.session)
    const allowed = cfg.injectOn.includes(scene)
    lastScene.set(payload.agent.session, allowed ? scene : 'suppressed')
    if (cfg.liveMode !== 'off' && allowed) {
      wakeTargets.set(payload.agent.session as object, {
        agent: payload.agent as unknown as { session: object; followup?: (message: unknown) => void },
      })
    }
    return undefined
  })

  ctx.on('agent/disposed', (payload): undefined => {
    const session = (payload as { agent?: { session?: object }; session?: object }).agent?.session ?? (payload as { session?: object }).session
    if (session === undefined) return undefined
    wakeTargets.delete(session as object)
    const injectedPaths = sessionFiles.get(session)
    if (injectedPaths !== undefined) {
      for (const key of injectedPaths) stopWatchIfUnused(key)
      sessionFiles.delete(session)
    }
    return undefined
  })

  // At most one copy of each file per session, and never a file the model
  // already has. The durable surface is the authority: it holds the blocks
  // we injected before, so a file already in the model's context is skipped
  // (across steps, across processes, and across the incremental injections
  // that follow a mid-session instruction load). The process ledger only
  // answers when the surface cannot be read.
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next()
    if (decision.kind === 'reject') return decision
    const session = agent.session as SessionLike
    const inboxNextStep = (agent as { inbox?: { nextStep?: readonly unknown[] } }).inbox?.nextStep ?? []
    const inBatch = decision.messages.some((m) => isOursSource((m as { source?: unknown }).source))
    if (inBatch) return decision
    // A step that is not one of our wakes means the user is driving this
    // session: it becomes the active one.
    activeSession = session

    // No recorded scene (fiber reloaded after a hot swap, or the agent was
    // created before this plugin activated): treat as startup so long-lived
    // sessions still get seeded — the surface dedup below keeps it to one copy.
    const scene = lastScene.get(session) ?? 'startup'
    if (scene === 'suppressed' || !cfg.injectOn.includes(scene)) return decision
    try {
      signal.throwIfAborted()
      const cwd = session.header?.cwd ?? process.cwd()
      const surface = await surfaceInjectionState(session)
      const already = surface === 'unknown' ? ledgerBlocks(session) : await injectedBlockKeys(session)
      // Wrapper language follows the browser-resolved locale synced into our
      // own config by the client half; final fallback English.
      const wrapper = wrapperFor(cfg.detectedLocale || undefined)
      const loaded = cfg.expandLoadedInstructions
        ? await collectLoadedInstructions(session, cwd, decision.messages, inboxNextStep)
        : []
      const bundle = await collectBundle(cfg, cwd, loaded, already, wrapper)
      const text = renderBundle(cfg, bundle)
      if (text === undefined) return decision
      const message = createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'context-imports', form: 'instructions' },
      })
      // Placement: append to the END of the step's message list — the same
      // position the stock skill-catalog uses. Context injections from
      // outer waterfall listeners (agent-instructions baseline, skill
      // catalog, …) join AFTER our inner pass, so only the tail is
      // guaranteed to sit behind all of them. The model reads our expanded
      // files last, right after the instructions that reference them.
      rememberBlocks(session, bundle.blocks)
      if (cfg.liveMode !== 'off') {
        const set = sessionFiles.get(session) ?? new Set<string>()
        for (const abs of bundle.filePaths) {
          set.add(abs.toLowerCase())
          // Remember the label this file was injected under, so the wake
          // message names it the way the injection block does.
          const label = bundle.fileLabels.get(abs.toLowerCase())
          if (label !== undefined) pathLabels.set(abs.toLowerCase(), label)
          ensureWatch(session as object, abs)
        }
        sessionFiles.set(session, set)
        if (cfg.liveMode === 'inject+wake') {
          wakeTargets.set(session as object, {
            agent: agent as unknown as { session: object; followup?: (message: unknown) => void },
          })
        }
      }
      ctx.logger.info('dsh-context-imports: injected %d file(s), %d missing, %d omitted (scene=%s)',
        bundle.fileCount, bundle.missingCount, bundle.omittedCount, scene)
      return {
        ...decision,
        messages: [...decision.messages, message],
      }
    } catch (error) {
      ctx.logger.warn('dsh-context-imports: injection failed: %o', error)
      return decision
    }
  })
}
