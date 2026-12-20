// Canvas tools: session-scoped, versioned Canvas and single-file local Site artifacts.
//
// The upstream bundle delegated every operation to a desktop product Host service
// (canvasInspect/canvasCreate/canvasEdit/canvasSuggest). AGH has no such Host service, and
// Canvas storage is product-specific business logic, so this plugin owns the store instead:
// each Canvas is a JSON document under <root>/<session>/<canvasId>/canvas.json, where every
// save appends an immutable version. Suggestions are review-only records that never change
// the Canvas content. The tool surface (names, arguments, ordering constraints, UTF-16
// offsets, byte-for-byte selection checks) stays compatible with the upstream contract so an
// existing prompt or Host implementation keeps working.

import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const Kind = Symbol.for('TypeBox.Kind')
const str = (options = {}) => ({ [Kind]: 'String', type: 'string', ...options })
const num = (options = {}) => ({ [Kind]: 'Number', type: 'number', ...options })
const obj = (properties, required = []) => ({
  [Kind]: 'Object',
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})

const ROOT_DIR_PROP = 'rootDir'
const DEFAULT_ROOT_DIRNAME = '.agh-canvases'
const TOOL_TIMEOUT_MS = 60_000

const ROOT_DIR_SCHEMA = str({
  description: `Canvas store directory; defaults to the AGH_CANVAS_DIR environment variable, then <cwd>/${DEFAULT_ROOT_DIRNAME}.`,
})

const CANVAS_OPERATION_SCHEMA = obj(
  {
    type: str({ enum: ['replace_range', 'replace_all'], description: 'Operation kind.' }),
    start: num({ description: 'UTF-16 start offset for replace_range.' }),
    end: num({ description: 'UTF-16 end offset for replace_range.' }),
    text: str({ description: 'Replacement text.' }),
  },
  ['type', 'text'],
)

const CANVAS_KINDS = new Set(['document', 'code', 'site'])

const READ_META = Object.freeze({
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
})

function text(value) {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] }
}

function failure(message) {
  return { content: [{ type: 'text', text: message }], isError: true }
}

class CanvasError extends Error {
  constructor(message, code) {
    super(message)
    this.name = 'CanvasError'
    this.code = code
  }
}

function resolveRootDir(args, config) {
  const candidate = [args?.[ROOT_DIR_PROP], config?.[ROOT_DIR_PROP], process.env.AGH_CANVAS_DIR].find(
    (value) => typeof value === 'string' && value.trim() !== '',
  )
  return path.resolve((candidate ?? path.join(process.cwd(), DEFAULT_ROOT_DIRNAME)).trim())
}

function safeSegment(value, fallback) {
  const raw = typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
  return raw.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120) || fallback
}

function sessionId(toolCtx) {
  return safeSegment(
    toolCtx?.session?.id ?? toolCtx?.agent?.session?.id ?? toolCtx?.agent?.id,
    'default',
  )
}

function canvasDir(rootDir, session, canvasId) {
  return path.join(rootDir, session, safeSegment(canvasId, 'canvas'))
}

function writeJsonAtomic(filePath, value) {
  mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  renameSync(tmp, filePath)
}

function readCanvas(rootDir, session, canvasId) {
  const dir = canvasDir(rootDir, session, canvasId)
  const filePath = path.join(dir, 'canvas.json')
  if (!existsSync(filePath)) {
    throw new CanvasError(
      `画布不存在：${canvasId}（会话 ${session}，存储目录 ${rootDir}）。请先调用 canvas_create 创建，并用返回的 canvas_id 操作。`,
      'CANVAS_NOT_FOUND',
    )
  }
  let record
  try {
    record = JSON.parse(readFileSync(filePath, 'utf8'))
  } catch (error) {
    throw new CanvasError(`画布文件损坏：${filePath}（${error instanceof Error ? error.message : String(error)}）`, 'CANVAS_CORRUPT')
  }
  if (!record || !Array.isArray(record.versions) || record.versions.length === 0) {
    throw new CanvasError(`画布缺少版本历史：${filePath}`, 'CANVAS_CORRUPT')
  }
  return { record, filePath, dir }
}

function currentVersion(record) {
  return record.versions[record.versions.length - 1]
}

function versionIdFor(index, content) {
  const digest = createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 12)
  return `v${index + 1}-${digest}`
}

function deriveTitle(content) {
  const firstLine = String(content ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line !== '') ?? ''
  const stripped = firstLine.replace(/^#+\s*/, '').replace(/<[^>]+>/g, '').trim()
  return (stripped || 'Untitled canvas').slice(0, 120)
}

function ensureSiteContent(kind, content) {
  if (kind !== 'site') return
  if (typeof content !== 'string' || content.trim() === '') {
    throw new CanvasError('Site 必须提供完整的单文件 HTML 内容。', 'INVALID_SITE_CONTENT')
  }
  if (!/<html[\s>]|<!doctype\s+html/i.test(content)) {
    throw new CanvasError('Site 内容必须是一个完整的单文件 HTML 文档（包含 <!doctype html> 或 <html>）。', 'INVALID_SITE_CONTENT')
  }
}

function applyOperations(baseContent, operations) {
  if (!Array.isArray(operations) || operations.length === 0) {
    throw new CanvasError('canvas_edit 需要提供 content 或非空的 operations 数组。', 'INVALID_OPERATIONS')
  }
  let replaceAll = null
  const ranges = []
  operations.forEach((operation, index) => {
    if (!operation || typeof operation !== 'object') {
      throw new CanvasError(`operations[${index}] 不是对象。`, 'INVALID_OPERATIONS')
    }
    if (typeof operation.text !== 'string') {
      throw new CanvasError(`operations[${index}].text 必须是字符串。`, 'INVALID_OPERATIONS')
    }
    if (operation.type === 'replace_all') {
      if (replaceAll !== null) {
        throw new CanvasError('operations 中最多只允许一个 replace_all。', 'INVALID_OPERATIONS')
      }
      replaceAll = operation.text
      return
    }
    if (operation.type !== 'replace_range') {
      throw new CanvasError(`operations[${index}].type 必须是 replace_range 或 replace_all。`, 'INVALID_OPERATIONS')
    }
    const { start, end } = operation
    if (!Number.isInteger(start) || !Number.isInteger(end)) {
      throw new CanvasError(`operations[${index}] 的 start/end 必须是整数 UTF-16 偏移量。`, 'INVALID_OPERATIONS')
    }
    if (start < 0 || end < start || end > baseContent.length) {
      throw new CanvasError(
        `operations[${index}] 的区间 [${start}, ${end}) 超出当前版本长度 ${baseContent.length}。`,
        'INVALID_OPERATIONS',
      )
    }
    ranges.push({ start, end, text: operation.text })
  })
  if (replaceAll !== null) {
    if (ranges.length > 0) {
      throw new CanvasError('replace_all 不能与 replace_range 混用。', 'INVALID_OPERATIONS')
    }
    return replaceAll
  }
  const ordered = [...ranges].sort((left, right) => left.start - right.start || left.end - right.end)
  for (let index = 1; index < ordered.length; index += 1) {
    if (ordered[index].start < ordered[index - 1].end) {
      throw new CanvasError(
        `operations 区间重叠：[${ordered[index - 1].start}, ${ordered[index - 1].end}) 与 [${ordered[index].start}, ${ordered[index].end})。请提供互不重叠的区间。`,
        'INVALID_OPERATIONS',
      )
    }
  }
  let result = ''
  let cursor = 0
  for (const range of ordered) {
    result += baseContent.slice(cursor, range.start) + range.text
    cursor = range.end
  }
  return result + baseContent.slice(cursor)
}

function summarize(record, extra = {}) {
  const version = currentVersion(record)
  return {
    canvas_id: record.id,
    kind: record.kind,
    title: record.title,
    language: record.language ?? null,
    version_id: version.version_id,
    version_count: record.versions.length,
    content: version.content,
    created_at: record.created_at,
    updated_at: version.created_at,
    suggestions: Array.isArray(record.suggestions) ? record.suggestions : [],
    ...extra,
  }
}

function canvasFailure(error) {
  if (error instanceof CanvasError) {
    return failure(`${error.message}（${error.code}）`)
  }
  return failure(error instanceof Error ? error.message : String(error))
}

export const main = {
  inject: ['tools', 'skills'],
  apply(ctx, config) {
    const settings = config ?? {}

    const registerOptions = (name, description, parameters, meta, execute) => {
      ctx.tools.register({
        name,
        description,
        parameters,
        meta: { ...meta },
        timeoutMs: TOOL_TIMEOUT_MS,
        async execute(args, toolCtx) {
          toolCtx?.signal?.throwIfAborted?.()
          try {
            return await execute(args ?? {}, toolCtx)
          } catch (error) {
            return canvasFailure(error)
          }
        },
      })
    }

    registerOptions(
      'canvas_inspect',
      '读取当前会话中的一个画布或本地 Site，返回内容与不可变版本号；编辑或建议前必须先检查。 / Read a Canvas or local Site in the current conversation, including its content and immutable version id. Always inspect before editing or suggesting.',
      obj(
        {
          canvas_id: str({ minLength: 1, description: '当前会话中的画布 id。' }),
          [ROOT_DIR_PROP]: ROOT_DIR_SCHEMA,
        },
        ['canvas_id'],
      ),
      READ_META,
      async (args, toolCtx) => {
        const { record } = readCanvas(resolveRootDir(args, settings), sessionId(toolCtx), args.canvas_id)
        return text(summarize(record))
      },
    )

    registerOptions(
      'canvas_create',
      '在当前会话中创建版本化文档、代码画布或本地单文件 HTML Site。 / Create a versioned document, code Canvas, or local single-file HTML Site in the current conversation.',
      obj(
        {
          title: str({ description: '可选标题；省略时根据内容推导。' }),
          kind: str({ enum: ['document', 'code', 'site'], description: '画布类型，默认 document。' }),
          language: str({ description: '代码语言；Site 固定为 html。' }),
          content: str({ description: '初始完整内容；Site 必须是完整的单文件 HTML。' }),
          change_summary: str({ description: '创建说明。' }),
          [ROOT_DIR_PROP]: ROOT_DIR_SCHEMA,
        },
        [],
      ),
      {
        isReadOnly: false,
        isDestructive: false,
        isConcurrencySafe: false,
        isOpenWorld: false,
      },
      async (args, toolCtx) => {
        const kind = typeof args.kind === 'string' ? args.kind : 'document'
        if (!CANVAS_KINDS.has(kind)) {
          throw new CanvasError(`kind 必须是 document、code 或 site，收到 ${kind}。`, 'INVALID_KIND')
        }
        const content = typeof args.content === 'string' ? args.content : ''
        ensureSiteContent(kind, content)
        const now = new Date().toISOString()
        const id = `canvas_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`
        const record = {
          schema_version: 1,
          id,
          kind,
          title: typeof args.title === 'string' && args.title.trim() !== '' ? args.title.trim().slice(0, 200) : deriveTitle(content),
          language: kind === 'site' ? 'html' : typeof args.language === 'string' ? args.language : null,
          created_at: now,
          suggestions: [],
          versions: [
            {
              version_id: versionIdFor(0, content),
              content,
              change_summary: typeof args.change_summary === 'string' ? args.change_summary : 'created',
              created_at: now,
            },
          ],
        }
        const rootDir = resolveRootDir(args, settings)
        const session = sessionId(toolCtx)
        const { filePath } = readCanvasOrCreatePath(rootDir, session, id)
        writeJsonAtomic(filePath, record)
        return text(summarize(record, { store: path.dirname(filePath) }))
      },
    )

    registerOptions(
      'canvas_edit',
      '保存一个新的不可变画布版本；先 inspect 并传入当前基础版本，可整体替换内容或提交互不重叠的操作。 / Save a new immutable Canvas or Site version. Inspect first and provide the current base version; use either full content or non-overlapping operations.',
      obj(
        {
          canvas_id: str({ minLength: 1, description: '当前会话中的画布 id。' }),
          base_version_id: str({ minLength: 1, description: 'canvas_inspect 返回的当前版本号。' }),
          content: str({ description: '整体替换内容；与 operations 互斥。' }),
          operations: { [Kind]: 'Array', type: 'array', items: CANVAS_OPERATION_SCHEMA, description: '针对同一不可变基础版本的精确编辑。' },
          change_summary: str({ description: '修改说明。' }),
          [ROOT_DIR_PROP]: ROOT_DIR_SCHEMA,
        },
        ['canvas_id', 'base_version_id'],
      ),
      {
        isReadOnly: false,
        isDestructive: true,
        isConcurrencySafe: false,
        isOpenWorld: false,
      },
      async (args, toolCtx) => {
        const rootDir = resolveRootDir(args, settings)
        const { record, filePath } = readCanvas(rootDir, sessionId(toolCtx), args.canvas_id)
        const base = currentVersion(record)
        if (args.base_version_id !== base.version_id) {
          throw new CanvasError(
            `版本冲突：base_version_id 为 ${args.base_version_id}，当前版本是 ${base.version_id}。请重新调用 canvas_inspect 获取最新内容与版本号。`,
            'VERSION_CONFLICT',
          )
        }
        const hasContent = typeof args.content === 'string'
        const hasOperations = Array.isArray(args.operations) && args.operations.length > 0
        if (hasContent === hasOperations) {
          throw new CanvasError('必须且只能提供 content 与 operations 之一。', 'INVALID_ARGUMENTS')
        }
        const nextContent = hasContent ? args.content : applyOperations(base.content, args.operations)
        ensureSiteContent(record.kind, nextContent)
        const now = new Date().toISOString()
        record.versions.push({
          version_id: versionIdFor(record.versions.length, nextContent),
          content: nextContent,
          change_summary: typeof args.change_summary === 'string' ? args.change_summary : 'edited',
          created_at: now,
        })
        writeJsonAtomic(filePath, record)
        return text(summarize(record))
      },
    )

    registerOptions(
      'canvas_suggest',
      '针对当前画布版本中的精确选区创建可审阅的行内建议，不修改画布内容。 / Create a reviewable inline suggestion against an exact selection in the current Canvas version without changing its content.',
      obj(
        {
          canvas_id: str({ minLength: 1, description: '当前会话中的画布 id。' }),
          base_version_id: str({ minLength: 1, description: 'canvas_inspect 返回的当前版本号。' }),
          start: num({ description: 'UTF-16 选区起始偏移。' }),
          end: num({ description: 'UTF-16 选区结束偏移。' }),
          selected_text: str({ description: '精确选中的文本；父级按字节逐一校验。' }),
          replacement_text: str({ description: '建议替换的文本。' }),
          instruction: str({ description: '理由或改写要求。' }),
          [ROOT_DIR_PROP]: ROOT_DIR_SCHEMA,
        },
        ['canvas_id', 'base_version_id', 'start', 'end', 'selected_text', 'replacement_text'],
      ),
      {
        isReadOnly: false,
        isDestructive: false,
        isConcurrencySafe: false,
        isOpenWorld: false,
      },
      async (args, toolCtx) => {
        const rootDir = resolveRootDir(args, settings)
        const { record, filePath } = readCanvas(rootDir, sessionId(toolCtx), args.canvas_id)
        const base = currentVersion(record)
        if (args.base_version_id !== base.version_id) {
          throw new CanvasError(
            `版本冲突：base_version_id 为 ${args.base_version_id}，当前版本是 ${base.version_id}。请重新调用 canvas_inspect。`,
            'VERSION_CONFLICT',
          )
        }
        const { start, end, selected_text: selectedText } = args
        if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > base.content.length) {
          throw new CanvasError(
            `选区 [${start}, ${end}) 无效，当前版本长度为 ${base.content.length}。`,
            'INVALID_SELECTION',
          )
        }
        const actual = base.content.slice(start, end)
        if (actual !== selectedText) {
          throw new CanvasError(
            `选中的文本与当前版本不一致：请求为 ${JSON.stringify(selectedText)}，实际为 ${JSON.stringify(actual)}。请重新 inspect 后再提交建议。`,
            'SELECTION_MISMATCH',
          )
        }
        const suggestion = {
          suggestion_id: `sug_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`,
          canvas_id: record.id,
          base_version_id: base.version_id,
          start,
          end,
          selected_text: selectedText,
          replacement_text: args.replacement_text,
          instruction: typeof args.instruction === 'string' ? args.instruction : '',
          status: 'pending',
          created_at: new Date().toISOString(),
        }
        if (!Array.isArray(record.suggestions)) record.suggestions = []
        record.suggestions.push(suggestion)
        writeJsonAtomic(filePath, record)
        return text({ suggestion })
      },
    )

    const skillBody = readFileSync(new URL('./skills/canvas-artifacts/SKILL.md', import.meta.url), 'utf8')
    ctx.skills.register({
      name: 'canvas-artifacts',
      description:
        'Create, version and review Canvas documents, code Canvases and single-file HTML Sites with inspect-first editing and byte-exact inline suggestions.',
      body: skillBody,
    })
  },
}

function readCanvasOrCreatePath(rootDir, session, canvasId) {
  const dir = canvasDir(rootDir, session, canvasId)
  mkdirSync(path.join(rootDir, session), { recursive: true })
  mkdirSync(dir, { recursive: true })
  return { dir, filePath: path.join(dir, 'canvas.json') }
}
