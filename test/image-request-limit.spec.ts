import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { ToolCallId } from '../src/compat.js'
import type { TranslatableMessage } from '../src/translate/resolved.js'
import { MessageId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, ImageBlock, Message } from '@deepseek-ai/dsh-llm'
import {
  hostSupportsImageOffload,
  imageRequestTarget,
  reactiveImageOffloadCount,
  requiredImageOffloadCount,
  resolveImages,
} from '../src/translate/resolved.js'
import {
  CLAUDE_REQUEST_IMAGE_BUDGET,
  ClaudeAdapter,
} from '../src/providers/claude.js'
import {
  COPILOT_API_URL,
  COPILOT_IMAGE_LIMIT,
  COPILOT_RESPONSES_URL,
  CopilotAdapter,
} from '../src/providers/copilot.js'
import { AccountTokenManager } from '../src/providers/accounts.js'
import type { ClaudeSession, CopilotSession } from '../src/auth/store.js'
import { AttachmentId, ImageVariantId } from '@deepseek-ai/dsh-attachment'
import type {
  AttachmentStore,
  ImageAttachmentRef,
  RequestImageAttachment,
} from '@deepseek-ai/dsh-attachment'

const LIMIT = { maxEdge: 2000, maxBytes: 3_750_000 }
const WIDE: ImageAttachmentRef = {
  attachmentId: AttachmentId('wide'),
  mediaType: 'image/png',
  bytes: 9,
  width: 2560,
  height: 1215,
}
const TALL: ImageAttachmentRef = {
  attachmentId: AttachmentId('tall'),
  mediaType: 'image/png',
  bytes: 9,
  width: 1800,
  height: 2329,
}
const SMALL: ImageAttachmentRef = {
  attachmentId: AttachmentId('small'),
  mediaType: 'image/png',
  bytes: 9,
  width: 800,
  height: 600,
}

function withImages(...refs: ImageAttachmentRef[]): Message[] {
  return [
    {
      id: MessageId('m'),
      role: 'user',
      source: { kind: 'user' },
      content: refs.map(
        (attachment) => ({ type: 'image', attachment }) satisfies ImageBlock,
      ),
    },
  ]
}

/** An attachment store recording which read each image took. */
function store(
  options: { projection?: 'unsupported'; hostPath?: string } = {},
) {
  const calls: string[] = []
  const targets: unknown[] = []
  const attachments = {
    imageHostPath: () => options.hostPath,
    readImage: async (ref: ImageAttachmentRef) => {
      calls.push(`stored:${ref.attachmentId}`)
      return { ref, data: new Uint8Array([111]) }
    },
    readImageRequest: async (
      ref: ImageAttachmentRef,
      target: unknown,
    ): Promise<RequestImageAttachment> => {
      if (options.projection === 'unsupported')
        throw new Error(
          'The mounted attachment provider cannot derive model-request images.',
        )
      calls.push(`request:${ref.attachmentId}`)
      targets.push(target)
      return {
        variantId: ImageVariantId('v'),
        attachment: ref,
        data: new Uint8Array([115]),
        mediaType: 'image/jpeg',
        bytes: 1,
        width: 1,
        height: 1,
        depth: 'uchar',
        space: 'srgb',
        hasAlpha: false,
      }
    },
  }
  return {
    attachments: attachments satisfies Pick<
      AttachmentStore,
      'readImage' | 'readImageRequest'
    > as unknown as AttachmentStore,
    calls,
    targets,
  }
}

test('image request targets fit the long edge and carry both host projection shapes', () => {
  // Pre-0.1.7 hosts read maxPixels, 0.1.7+ hosts read width/height.
  assert.deepEqual(imageRequestTarget(WIDE, LIMIT), {
    width: 2000,
    height: 949,
    maxPixels: 1_898_000,
    maxBytes: 3_750_000,
    maxImageBytes: 3_750_000,
    imageTargetBytes: 3_750_000,
  })
  assert.deepEqual(imageRequestTarget(TALL, LIMIT), {
    width: 1545,
    height: 2000,
    maxPixels: 3_090_000,
    maxBytes: 3_750_000,
    maxImageBytes: 3_750_000,
    imageTargetBytes: 3_750_000,
  })
  assert.equal(
    imageRequestTarget({ width: 2000, height: 2000 }, LIMIT),
    undefined,
  )
  assert.equal(imageRequestTarget(SMALL, LIMIT), undefined)
})

test('both host target formats stay valid even when the preferred size exceeds the cap', () => {
  for (const ref of [
    WIDE,
    TALL,
    { ...SMALL, bytes: LIMIT.maxBytes + 1 },
    { ...TALL, width: 1 },
  ]) {
    for (const limit of [
      LIMIT,
      { ...LIMIT, softBytes: 1_000_000 },
      { ...LIMIT, softBytes: 5_000_000 },
    ]) {
      const target = imageRequestTarget(ref, limit)
      assert.ok(target)
      for (const value of [
        target.width,
        target.height,
        target.maxBytes,
        target.maxImageBytes,
        target.imageTargetBytes,
      ]) {
        assert.ok(Number.isSafeInteger(value) && value > 0)
      }
      assert.equal(target.maxImageBytes, LIMIT.maxBytes)
      assert.equal(target.imageTargetBytes, target.maxBytes)
      assert.ok(target.imageTargetBytes <= target.maxImageBytes)
    }
  }
})

test('invalid route limits and a host hard-cap failure never send the stored original', async () => {
  const { attachments, calls } = store()
  for (const invalid of [
    { maxEdge: 1.5 },
    { maxBytes: 0 },
    { softBytes: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    await assert.rejects(
      resolveImages(withImages(TALL), attachments, undefined, {
        ...LIMIT,
        ...invalid,
      }),
      RangeError,
    )
  }
  const failure = Object.assign(new Error('image too large'), {
    code: 'IMAGE_REQUEST_TOO_LARGE',
  })
  attachments.readImageRequest = async () => {
    throw failure
  }
  await assert.rejects(
    resolveImages(withImages(TALL), attachments, undefined, LIMIT),
    failure,
  )
  assert.deepEqual(calls, [])
})

test('softBytes re-encodes a large stored image without changing its dimensions', () => {
  const limit = { ...LIMIT, softBytes: 1_000_000 }
  assert.equal(
    imageRequestTarget({ ...SMALL, bytes: 1_000_000 }, limit),
    undefined,
  )
  assert.deepEqual(imageRequestTarget({ ...SMALL, bytes: 1_000_001 }, limit), {
    width: 800,
    height: 600,
    maxPixels: 480_000,
    maxBytes: 1_000_000,
    maxImageBytes: 3_750_000,
    imageTargetBytes: 1_000_000,
  })
})

test('soft-byte projection passes the capped maxBytes to the host reader', async () => {
  const fixture = store()
  await resolveImages(
    withImages({ ...SMALL, bytes: 1_000_001 }),
    fixture.attachments,
    undefined,
    { ...LIMIT, softBytes: 1_000_000 },
  )
  assert.deepEqual(fixture.targets, [
    {
      width: 800,
      height: 600,
      maxPixels: 480_000,
      maxBytes: 1_000_000,
      maxImageBytes: 3_750_000,
      imageTargetBytes: 1_000_000,
    },
  ])
})

test('a limited route sends oversized images downscaled and leaves the rest as stored', async () => {
  const { attachments, calls, targets } = store()
  const [message] = await resolveImages(
    withImages(WIDE, SMALL),
    attachments,
    undefined,
    LIMIT,
  )
  assert.deepEqual(calls, ['request:wide', 'stored:small'])
  assert.deepEqual(targets, [imageRequestTarget(WIDE, LIMIT)])
  assert.deepEqual(message!.content[0], {
    type: 'image',
    mediaType: 'image/jpeg',
    dataBase64: 'cw==',
  })
  // The reference the model may reuse still names the stored attachment.
  assert.match(
    (message!.content[1] as { text: string }).text,
    /"attachmentId":"wide","mediaType":"image\/png","bytes":9,"width":2560/,
  )
  assert.deepEqual(message!.content[2], {
    type: 'image',
    mediaType: 'image/png',
    dataBase64: 'bw==',
  })
})

test('without a limit, or on a host that cannot project, images are sent as stored', async () => {
  const unlimited = store()
  await resolveImages(withImages(WIDE), unlimited.attachments)
  assert.deepEqual(unlimited.calls, ['stored:wide'])
  const unsupported = store({ projection: 'unsupported' })
  const [message] = await resolveImages(
    withImages(WIDE),
    unsupported.attachments,
    undefined,
    LIMIT,
  )
  assert.deepEqual(unsupported.calls, ['stored:wide'])
  assert.deepEqual(message!.content[0], {
    type: 'image',
    mediaType: 'image/png',
    dataBase64: 'bw==',
  })
})

/** A Claude adapter on one logged-in account whose requests `fetch` answers. */
function claudeAdapter(attachments: unknown) {
  const session: ClaudeSession = {
    accessToken: 'at',
    refreshToken: 'rt',
    expiresAt: Date.now() + 3_600_000,
    scopes: 'scope',
  }
  const tokens = new AccountTokenManager<ClaudeSession>({
    provider: 'claude',
    displayName: 'Test',
    makeOptions: () => ({
      preemptMs: 0,
      refresh: (s) => Promise.resolve(s),
      isPermanent: () => false,
    }),
    io: {
      list: () => Promise.resolve([{ key: 'acct', session }]),
      get: () => Promise.resolve(session),
      save: () => Promise.resolve(),
      remove: () => Promise.resolve(),
    },
  })
  return new ClaudeAdapter({
    models: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5' }],
    streamIdleTimeoutMs: 1000,
    tokens,
    discovery: false,
    resolveAttachments: () => attachments as never,
    resolveCliVersion: async () => '2.1.999',
  })
}

/** Drain a stubbed Claude turn; return its error and request count. */
async function claudeTurn(
  messages: Message[],
  attachments: unknown,
): Promise<{ error: unknown; fetches: number }> {
  let fetches = 0
  const original = globalThis.fetch
  globalThis.fetch = (async () => {
    fetches += 1
    return new Response('{}', { status: 400 })
  }) as typeof globalThis.fetch
  try {
    const options: GenerateOptions = {
      provider: 'claude',
      model: 'claude-opus-5-5',
      messages,
      maxTokens: 1_000,
    }
    for await (const _chunk of claudeAdapter(attachments).stream(options)) {
      /* drain */
    }
    return { error: undefined, fetches }
  } catch (error: unknown) {
    return { error, fetches }
  } finally {
    globalThis.fetch = original
  }
}

/** An attachment store whose every image reads back as `bytes` raw bytes. */
function sizedStore(bytes: number) {
  const data = new Uint8Array(bytes)
  return {
    readImage: async (ref: unknown) => ({ ref, data }),
    readImageRequest: async (ref: unknown) => ({
      attachment: ref,
      data,
      mediaType: 'image/png',
    }),
  }
}

test('Claude turns send images within the 2000px many-image limit (#110)', async () => {
  const { attachments, calls } = store()
  const { error } = await claudeTurn(withImages(TALL), attachments)
  assert.ok(error instanceof Error)
  assert.deepEqual(calls, ['request:tall'])
})

/** Resolved user turn carrying one inline image per given base64 length. */
function resolvedImages(...lengths: number[]): TranslatableMessage[] {
  return [
    {
      role: 'user',
      content: lengths.map((length) => ({
        type: 'image',
        mediaType: 'image/png',
        dataBase64: 'A'.repeat(length),
      })),
    },
  ]
}

test('a request within the image budget needs no offload', () => {
  assert.equal(requiredImageOffloadCount(resolvedImages(40, 60), 100), 0)
})

test('the oldest images are offloaded until the rest fit the budget', () => {
  assert.equal(
    requiredImageOffloadCount(resolvedImages(50, 30, 40, 20), 100),
    1,
  )
  assert.equal(
    requiredImageOffloadCount(resolvedImages(10, 10, 90, 20), 100),
    3,
  )
})

test('tool-result images count toward the budget and assistant images do not', () => {
  const messages: TranslatableMessage[] = [
    { role: 'assistant', content: resolvedImages(500)[0]!.content },
    {
      role: 'user',
      content: [
        {
          type: 'tool-result',
          toolCallId: ToolCallId('call'),
          content: resolvedImages(80)[0]!.content,
        },
      ],
    },
    ...resolvedImages(80),
  ]
  assert.equal(requiredImageOffloadCount(messages, 100), 1)
})

test('this host records image offloads', () => {
  assert.equal(hostSupportsImageOffload(), true)
})

test('Claude asks the host to offload the oldest images instead of sending an oversized request', async () => {
  // 7 images of 3.75MB raw (5MB base64) total 35MB, over the 20MiB budget;
  // offloading the oldest 3 leaves 4 (20MB), which fits.
  const raw = 3_750_000
  const refs = Array.from({ length: 7 }, (_, index) => ({
    ...SMALL,
    attachmentId: AttachmentId(`shot${index}`),
    bytes: raw,
  }))
  const { error, fetches } = await claudeTurn(
    withImages(...refs),
    sizedStore(raw),
  )
  assert.equal(fetches, 0, 'nothing is sent before the host offloads')
  assert.ok(error instanceof Error)
  const failure = error as Error & {
    code?: string
    failure?: { offloadImages?: number }
  }
  assert.equal(failure.code, 'IMAGE_OFFLOAD_REQUIRED')
  const base64 = Math.ceil(raw / 3) * 4
  assert.equal(
    failure.failure?.offloadImages,
    7 - Math.floor(CLAUDE_REQUEST_IMAGE_BUDGET / base64),
  )
})

test('Claude sends a request whose images fit the budget', async () => {
  const refs = Array.from({ length: 3 }, (_, index) => ({
    ...SMALL,
    attachmentId: AttachmentId(`shot${index}`),
    bytes: 1_000_000,
  }))
  const { error, fetches } = await claudeTurn(
    withImages(...refs),
    sizedStore(1_000_000),
  )
  assert.equal(fetches, 1)
  assert.notEqual((error as { code?: string }).code, 'IMAGE_OFFLOAD_REQUIRED')
})

const COPILOT_WIRES = [
  { model: 'gemini-4-neon', url: COPILOT_API_URL },
  { model: 'gpt-5.6', url: COPILOT_RESPONSES_URL },
] as const

interface CopilotTurnCall {
  url: string
  headers: Record<string, string>
  body: string
}

interface CopilotTurnOptions {
  model?: 'gemini-4-neon' | 'gpt-5.6'
  mapHostPath?: ((hostPath: string) => string | undefined) | undefined
  onRefresh?: (session: CopilotSession) => Promise<CopilotSession>
  fetchFn?: (url: unknown, init?: unknown) => Promise<Response>
}

/** A Copilot adapter whose API calls are answered by the injected global fake. */
function copilotAdapter(
  attachments: unknown,
  options: CopilotTurnOptions = {},
) {
  let session: CopilotSession = {
    accessToken: 'at',
    refreshToken: 'rt',
    expiresAt: Date.now() + 3_600_000,
  }
  const tokens = new AccountTokenManager<CopilotSession>({
    provider: 'copilot',
    displayName: 'Test',
    makeOptions: () => ({
      preemptMs: 0,
      refresh: async (current) => {
        session =
          options.onRefresh === undefined
            ? current
            : await options.onRefresh(current)
        return session
      },
      isPermanent: () => false,
    }),
    io: {
      list: () => Promise.resolve([{ key: 'acct', session }]),
      get: () => Promise.resolve(session),
      save: (_account, next) => {
        session = next
        return Promise.resolve()
      },
      remove: () => Promise.resolve(),
    },
  })
  return new CopilotAdapter({
    models: [
      {
        id: 'gemini-4-neon',
        name: 'Gemini 4 Neon',
        wire: 'chat-completions',
        inputModalities: ['text', 'image'],
      },
      {
        id: 'gpt-5.6',
        name: 'GPT 5.6',
        wire: 'responses',
        inputModalities: ['text', 'image'],
      },
    ],
    streamIdleTimeoutMs: 1000,
    tokens,
    discovery: false,
    fetchFn: (options.fetchFn ??
      (async () => new Response('["1.107.0"]', { status: 200 }))) as never,
    resolveAttachments: () => attachments as never,
    resolveHostPathMapper: () => options.mapHostPath,
  })
}

/** Drain one Copilot turn and retain each provider request for wire assertions. */
async function copilotTurn(
  messages: Message[],
  attachments: unknown,
  statusOrRespond:
    number | ((call: CopilotTurnCall, index: number) => Response),
  options: CopilotTurnOptions = {},
): Promise<{
  error: unknown
  fetches: number
  body: string
  calls: CopilotTurnCall[]
}> {
  const calls: CopilotTurnCall[] = []
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    const headers: Record<string, string> = {}
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value
    })
    const call: CopilotTurnCall = {
      url,
      headers,
      body: String(init?.body ?? ''),
    }
    const index = calls.length
    calls.push(call)
    if (typeof statusOrRespond === 'function')
      return statusOrRespond(call, index)
    return new Response(
      statusOrRespond === 413 ? 'Request Entity Too Large\n' : '{}',
      { status: statusOrRespond },
    )
  }
  try {
    const generate: GenerateOptions = {
      provider: 'copilot',
      model: options.model ?? 'gemini-4-neon',
      messages,
      maxTokens: 1_000,
    }
    for await (const _chunk of copilotAdapter(attachments, options).stream(
      generate,
    )) {
      /* drain */
    }
    return {
      error: undefined,
      fetches: calls.length,
      body: calls.at(-1)?.body ?? '',
      calls,
    }
  } catch (error: unknown) {
    return {
      error,
      fetches: calls.length,
      body: calls.at(-1)?.body ?? '',
      calls,
    }
  } finally {
    globalThis.fetch = original
  }
}

/** Per-attachment sizes plus optional host paths for offload placeholders. */
function sizedStoreById(
  sizes: Record<string, number>,
  options: { hostPathPrefix?: string } = {},
) {
  return {
    imageHostPath: (ref: { attachmentId: string }) =>
      options.hostPathPrefix === undefined
        ? undefined
        : `${options.hostPathPrefix}/${ref.attachmentId}.png`,
    readImage: async (ref: { attachmentId: string }) => ({
      ref,
      data: new Uint8Array(sizes[ref.attachmentId] ?? 1),
    }),
    readImageRequest: async (ref: { attachmentId: string }) => ({
      attachment: ref,
      data: new Uint8Array(sizes[ref.attachmentId] ?? 1),
      mediaType: 'image/png',
    }),
  }
}

/** Apply the host's oldest-first durable omission decision to retained inputs. */
function markOldestImagesOffloaded(
  messages: readonly Message[],
  count: number,
): Message[] {
  let remaining = count
  return messages.map((message) => {
    if (message.role === 'assistant' || remaining <= 0) return message
    return {
      ...message,
      content: message.content.map((block) => {
        if (
          block.type === 'image' &&
          block.offloaded !== true &&
          remaining > 0
        ) {
          remaining -= 1
          return { ...block, offloaded: true as const }
        }
        return block
      }),
    }
  })
}

/** A 413 body that records whether the adapter cancelled it before throwing. */
function tracked413Response(): {
  response: Response
  cancelled: () => boolean
} {
  let didCancel = false
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('Request Entity Too Large\n'))
    },
    pull(controller) {
      controller.close()
    },
    cancel() {
      didCancel = true
    },
  })
  return {
    response: new Response(body, { status: 413 }),
    cancelled: () => didCancel,
  }
}

test('nested offloads expose read-only paths without changing assistant block positions', async () => {
  const oldRef = {
    ...SMALL,
    attachmentId: AttachmentId('old'),
    mediaType: 'image/png' as const,
  }
  const newRef = {
    ...SMALL,
    attachmentId: AttachmentId('new'),
    mediaType: 'image/png' as const,
  }
  const attachments = sizedStoreById(
    { old: 10, new: 20 },
    { hostPathPrefix: 'host' },
  )
  const [nested] = await resolveImages(
    [
      {
        role: 'user',
        content: [
          {
            type: 'tool-result',
            toolCallId: ToolCallId('call'),
            content: [
              { type: 'image', attachment: oldRef, offloaded: true } as never,
              { type: 'image', attachment: newRef } as never,
            ],
          } as never,
        ],
      },
    ],
    attachments as never,
    undefined,
    undefined,
    (hostPath) => `/work/${hostPath}`,
  )
  const serialized = JSON.stringify(nested)
  assert.match(serialized, /read-only[^"]*\\"\/work\/host\/old\.png\\"/)
  assert.match(serialized, /dataBase64/)

  const reasoning = { type: 'reasoning', text: 'private replay item' }
  const [assistant] = await resolveImages(
    [
      {
        role: 'assistant',
        content: [reasoning, { type: 'image', attachment: newRef } as never],
      },
    ] as never,
    attachments as never,
  )
  assert.equal(assistant?.content.length, 2)
  assert.equal(assistant?.content[0], reasoning)
  assert.equal(assistant?.content[1]?.type, 'image')
})

test('reactiveImageOffloadCount targets half the bytes but keeps the newest image for one retry', () => {
  assert.equal(
    reactiveImageOffloadCount([
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    ]),
    0,
  )
  assert.equal(
    reactiveImageOffloadCount([
      { role: 'assistant', content: resolvedImages(500)[0]!.content },
    ]),
    0,
  )
  assert.equal(reactiveImageOffloadCount(resolvedImages(100)), 1)
  assert.equal(reactiveImageOffloadCount(resolvedImages(0)), 1)
  assert.equal(reactiveImageOffloadCount(resolvedImages(100, 100)), 1)
  assert.equal(reactiveImageOffloadCount(resolvedImages(100, 100, 100, 100)), 2)
  assert.equal(reactiveImageOffloadCount(resolvedImages(10, 100)), 1)
  assert.equal(reactiveImageOffloadCount(resolvedImages(10, 10, 10, 100)), 3)
  assert.equal(reactiveImageOffloadCount(resolvedImages(100, 10, 10, 10)), 1)
  const messages: TranslatableMessage[] = [
    { role: 'assistant', content: resolvedImages(500)[0]!.content },
    {
      role: 'user',
      content: [
        {
          type: 'tool-result',
          toolCallId: ToolCallId('call'),
          content: resolvedImages(60)[0]!.content,
        },
      ],
    },
    ...resolvedImages(40),
  ]
  assert.equal(reactiveImageOffloadCount(messages), 1)
})

test('Copilot downscales oversized and heavy images using COPILOT_IMAGE_LIMIT', async () => {
  for (const { model, url } of COPILOT_WIRES) {
    const { attachments, calls: storeCalls, targets } = store()
    const heavy = {
      ...SMALL,
      attachmentId: AttachmentId('heavy'),
      bytes: 2_500_000,
    }
    const { calls } = await copilotTurn(
      withImages(TALL, heavy, SMALL),
      attachments,
      400,
      { model },
    )
    assert.equal(calls[0]?.url, url)
    assert.deepEqual(storeCalls, [
      'request:tall',
      'request:heavy',
      'stored:small',
    ])
    assert.deepEqual(targets, [
      imageRequestTarget(TALL, COPILOT_IMAGE_LIMIT),
      imageRequestTarget(heavy, COPILOT_IMAGE_LIMIT),
    ])
  }
})

test('Copilot converts HTTP 413 with retained images into IMAGE_OFFLOAD_REQUIRED on chat-completions and responses', async () => {
  for (const { model, url } of COPILOT_WIRES) {
    const refs = Array.from({ length: 4 }, (_, index) => ({
      ...SMALL,
      attachmentId: AttachmentId(`shot${index}`),
      bytes: 500_000,
    }))
    const tracked = tracked413Response()
    const { error, fetches, calls } = await copilotTurn(
      withImages(...refs),
      sizedStore(500_000),
      () => tracked.response,
      { model },
    )
    assert.equal(fetches, 1)
    assert.equal(calls[0]?.url, url)
    assert.equal(tracked.cancelled(), true)
    assert.ok(error instanceof Error)
    const failure = error as Error & {
      code?: string
      failure?: { status?: number; offloadImages?: number }
    }
    assert.equal(failure.code, 'IMAGE_OFFLOAD_REQUIRED')
    assert.equal(failure.failure?.status, 413)
    assert.equal(failure.failure?.offloadImages, 2)
  }
})

test('Copilot preserves HTTP_413 when no retained input images exist to offload', async () => {
  for (const { model, url } of COPILOT_WIRES) {
    const textOnly: Message[] = [
      {
        id: MessageId('m'),
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'huge text without images' }],
      },
    ]
    const { error, fetches, calls } = await copilotTurn(
      textOnly,
      store().attachments,
      413,
      { model },
    )
    assert.equal(fetches, 1)
    assert.equal(calls[0]?.url, url)
    assert.ok(error instanceof Error)
    const failure = error as Error & {
      code?: string
      failure?: { offloadImages?: number }
    }
    assert.equal(failure.code, 'HTTP_413')
    assert.equal(failure.failure?.offloadImages, undefined)

    const attachment = {
      ...SMALL,
      mediaType: 'image/png' as const,
      attachmentId: AttachmentId('small'),
    }
    const allOffloaded: Message[] = [
      {
        id: MessageId('m2'),
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'image', attachment, offloaded: true } as never],
      },
    ]
    const second = await copilotTurn(
      allOffloaded,
      store({ hostPath: 'host/small.png' }).attachments,
      413,
      { model, mapHostPath: (hostPath) => `/work/${hostPath}` },
    )
    assert.equal(second.calls[0]?.url, url)
    assert.equal((second.error as { code?: string }).code, 'HTTP_413')
    assert.match(second.body, /read-only[^"]*\\"\/work\/host\/small\.png\\"/)
  }
})

test('Copilot repeated 413 keeps the newest image for one retry before offloading it', async () => {
  for (const { model, url } of COPILOT_WIRES) {
    const refs = [
      { ...SMALL, attachmentId: AttachmentId('shot0'), bytes: 50_000 },
      { ...SMALL, attachmentId: AttachmentId('shot1'), bytes: 50_000 },
      { ...SMALL, attachmentId: AttachmentId('shot2'), bytes: 50_000 },
      { ...SMALL, attachmentId: AttachmentId('latest'), bytes: 500_000 },
    ]
    const attachments = sizedStoreById(
      { shot0: 50_000, shot1: 50_000, shot2: 50_000, latest: 500_000 },
      { hostPathPrefix: 'host' },
    )
    const mapHostPath = (hostPath: string): string => `/work/${hostPath}`
    let messages = withImages(...refs)

    const first413 = tracked413Response()
    const first = await copilotTurn(
      messages,
      attachments,
      () => first413.response,
      {
        model,
        mapHostPath,
      },
    )
    assert.equal(first.fetches, 1)
    assert.equal(first.calls[0]?.url, url)
    assert.equal((first.body.match(/data:image\/png;base64,/g) ?? []).length, 4)
    assert.equal(first413.cancelled(), true)
    const firstFailure = first.error as Error & {
      code?: string
      failure?: { status?: number; offloadImages?: number }
    }
    assert.equal(firstFailure.code, 'IMAGE_OFFLOAD_REQUIRED')
    assert.equal(firstFailure.failure?.offloadImages, 3)

    messages = markOldestImagesOffloaded(
      messages,
      firstFailure.failure!.offloadImages!,
    )
    const second413 = tracked413Response()
    const second = await copilotTurn(
      messages,
      attachments,
      () => second413.response,
      {
        model,
        mapHostPath,
      },
    )
    assert.equal(second.fetches, 1)
    assert.equal(second.calls[0]?.url, url)
    assert.equal(
      (second.body.match(/data:image\/png;base64,/g) ?? []).length,
      1,
    )
    assert.match(second.body, /read-only[^"]*\\"\/work\/host\/shot0\.png\\"/)
    assert.doesNotMatch(second.body, /\/work\/host\/latest\.png/)
    assert.equal(second413.cancelled(), true)
    const secondFailure = second.error as Error & {
      code?: string
      failure?: { status?: number; offloadImages?: number }
    }
    assert.equal(secondFailure.code, 'IMAGE_OFFLOAD_REQUIRED')
    assert.equal(secondFailure.failure?.offloadImages, 1)

    messages = markOldestImagesOffloaded(
      messages,
      secondFailure.failure!.offloadImages!,
    )
    const third = await copilotTurn(messages, attachments, 413, {
      model,
      mapHostPath,
    })
    assert.equal(third.fetches, 1)
    assert.equal(third.calls[0]?.url, url)
    assert.equal((third.body.match(/data:image\/png;base64,/g) ?? []).length, 0)
    assert.match(third.body, /read-only[^"]*\\"\/work\/host\/latest\.png\\"/)
    const thirdFailure = third.error as Error & {
      code?: string
      failure?: { status?: number; offloadImages?: number }
    }
    assert.equal(thirdFailure.code, 'HTTP_413')
    assert.equal(thirdFailure.failure?.offloadImages, undefined)
  }
})

test('Copilot retries 401 with forced refresh and still converts a subsequent 413 into IMAGE_OFFLOAD_REQUIRED', async () => {
  for (const [wireIndex, { model, url }] of COPILOT_WIRES.entries()) {
    const refs = [
      { ...SMALL, attachmentId: AttachmentId('shot0'), bytes: 50_000 },
      { ...SMALL, attachmentId: AttachmentId('latest'), bytes: 500_000 },
    ]
    const attachments = sizedStoreById({ shot0: 50_000, latest: 500_000 })
    const refreshedVersion = `1.108.${wireIndex + 1}`
    let refreshes = 0
    let vscodeFetches = 0
    let vscodeFetchesAt401 = 0
    const tracked413 = tracked413Response()
    const { error, fetches, calls } = await copilotTurn(
      withImages(...refs),
      attachments,
      (_call, index) => {
        if (index === 0) {
          vscodeFetchesAt401 = vscodeFetches
          return new Response('IDE token expired', { status: 401 })
        }
        return tracked413.response
      },
      {
        model,
        onRefresh: async (session) => {
          refreshes += 1
          return { ...session, accessToken: 'at-refreshed' }
        },
        fetchFn: async () => {
          vscodeFetches += 1
          return new Response(JSON.stringify([refreshedVersion]), {
            status: 200,
          })
        },
      },
    )
    assert.equal(fetches, 2)
    assert.deepEqual(
      calls.map((call) => call.url),
      [url, url],
    )
    assert.deepEqual(
      calls.map((call) => call.headers.authorization),
      ['Bearer at', 'Bearer at-refreshed'],
    )
    assert.equal(refreshes, 1)
    assert.equal(vscodeFetches, vscodeFetchesAt401 + 1)
    assert.equal(
      calls[1]?.headers['editor-version'],
      `vscode/${refreshedVersion}`,
    )
    assert.equal(tracked413.cancelled(), true)
    assert.ok(error instanceof Error)
    const failure = error as Error & {
      code?: string
      failure?: { status?: number; offloadImages?: number }
    }
    assert.equal(failure.code, 'IMAGE_OFFLOAD_REQUIRED')
    assert.equal(failure.failure?.offloadImages, 1)
  }
})

// Isolate namespace exports in a child process: ESM bindings cannot be mocked
// in place. Fetch stays stubbed and the hermetic preloader forbids live I/O.
test('a host without the offload exports still receives images unchanged', () => {
  const adapterUrl = new URL('../src/providers/claude.js', import.meta.url).href
  const accountsUrl = new URL('../src/providers/accounts.js', import.meta.url)
    .href
  const hermetic = new URL('../../test/hermetic.mjs', import.meta.url)
  for (const missing of ['IMAGE_OFFLOAD_REQUIRED_CODE', 'offloadedImageText']) {
    const script = `
      import { registerHooks } from 'node:module';
      const real = import.meta.resolve('@deepseek-ai/dsh-llm');
      const source = 'export * from ' + JSON.stringify(real)
        + '; export const ${missing} = undefined;';
      const replacement = 'data:text/javascript,' + encodeURIComponent(source);
      registerHooks({ resolve(specifier, context, next) {
        return specifier === '@deepseek-ai/dsh-llm'
          ? { url: replacement, shortCircuit: true }
          : next(specifier, context);
      }});
      const { ClaudeAdapter } = await import(${JSON.stringify(adapterUrl)});
      const { AccountTokenManager } = await import(${JSON.stringify(accountsUrl)});
      const session = { accessToken: 'at', refreshToken: 'rt',
        expiresAt: Date.now() + 3600000, scopes: 'scope' };
      const tokens = new AccountTokenManager({ provider: 'claude', displayName: 'Test',
        makeOptions: () => ({ preemptMs: 0, refresh: async s => s, isPermanent: () => false }),
        io: { list: async () => [{ key: 'acct', session }], get: async () => session,
          save: async () => {}, remove: async () => {} } });
      let fetches = 0;
      globalThis.fetch = async () => { fetches++; return new Response('{}', { status: 400 }); };
      const data = new Uint8Array(3750000);
      const adapter = new ClaudeAdapter({ models: [{ id: 'claude-opus-5-5' }],
        streamIdleTimeoutMs: 1000, tokens, discovery: false,
        resolveCliVersion: async () => '2.1.999',
        resolveAttachments: () => ({ readImage: async ref => ({ ref, data }) }) });
      const messages = [{ id: 'm', role: 'user', source: { kind: 'user' },
        content: Array.from({ length: 7 }, (_, i) => ({ type: 'image', attachment: {
          attachmentId: 'shot' + i, mediaType: 'image/png', bytes: data.length,
          width: 800, height: 600 } })) }];
      let code;
      try { for await (const chunk of adapter.stream({ provider: 'claude',
        model: 'claude-opus-5-5', messages, maxTokens: 1000 })) {} }
      catch (error) { code = error.code; }
      console.log(JSON.stringify({ fetches, code }));
    `
    const child = spawnSync(
      process.execPath,
      ['--import', hermetic.href, '--input-type=module', '-e', script],
      { encoding: 'utf8' },
    )
    assert.equal(child.status, 0, child.stderr)
    const result = JSON.parse(child.stdout) as {
      fetches: number
      code?: string
    }
    assert.equal(result.fetches, 1, missing)
    assert.notEqual(result.code, 'IMAGE_OFFLOAD_REQUIRED', missing)
  }
})

test('a host without offload exports preserves the original Copilot HTTP_413', () => {
  const adapterUrl = new URL('../src/providers/copilot.js', import.meta.url)
    .href
  const accountsUrl = new URL('../src/providers/accounts.js', import.meta.url)
    .href
  const hermetic = new URL('../../test/hermetic.mjs', import.meta.url)
  for (const missing of ['IMAGE_OFFLOAD_REQUIRED_CODE', 'offloadedImageText']) {
    const script = `
      import { registerHooks } from 'node:module';
      const real = import.meta.resolve('@deepseek-ai/dsh-llm');
      const source = 'export * from ' + JSON.stringify(real)
        + '; export const ${missing} = undefined;';
      const replacement = 'data:text/javascript,' + encodeURIComponent(source);
      registerHooks({ resolve(specifier, context, next) {
        return specifier === '@deepseek-ai/dsh-llm'
          ? { url: replacement, shortCircuit: true }
          : next(specifier, context);
      }});
      const { CopilotAdapter } = await import(${JSON.stringify(adapterUrl)});
      const { AccountTokenManager } = await import(${JSON.stringify(accountsUrl)});
      const session = { accessToken: 'at', refreshToken: 'rt', expiresAt: Date.now() + 3600000 };
      const tokens = new AccountTokenManager({ provider: 'copilot', displayName: 'Test',
        makeOptions: () => ({ preemptMs: 0, refresh: async s => s, isPermanent: () => false }),
        io: { list: async () => [{ key: 'acct', session }], get: async () => session,
          save: async () => {}, remove: async () => {} } });
      const data = new Uint8Array(1000);
      const attachments = { readImage: async ref => ({ ref, data }),
        readImageRequest: async ref => ({ attachment: ref, data, mediaType: 'image/png' }) };
      const adapter = new CopilotAdapter({ models: [{ id: 'gemini-4-neon',
        wire: 'chat-completions', inputModalities: ['text', 'image'] }],
        streamIdleTimeoutMs: 1000, tokens, discovery: false,
        fetchFn: async () => new Response('["1.107.0"]', { status: 200 }),
        resolveAttachments: () => attachments });
      let fetches = 0;
      globalThis.fetch = async () => { fetches++; return new Response('too large', { status: 413 }); };
      const messages = [{ id: 'm', role: 'user', source: { kind: 'user' },
        content: [{ type: 'image', attachment: { attachmentId: 'shot', mediaType: 'image/png',
          bytes: data.length, width: 800, height: 600 } }] }];
      let code;
      try { for await (const chunk of adapter.stream({ provider: 'copilot',
        model: 'gemini-4-neon', messages, maxTokens: 1000 })) {} }
      catch (error) { code = error.code; }
      console.log(JSON.stringify({ fetches, code }));
    `
    const child = spawnSync(
      process.execPath,
      ['--import', hermetic.href, '--input-type=module', '-e', script],
      { encoding: 'utf8' },
    )
    assert.equal(child.status, 0, child.stderr)
    const result = JSON.parse(child.stdout) as {
      fetches: number
      code?: string
    }
    assert.equal(result.fetches, 1, missing)
    assert.equal(result.code, 'HTTP_413', missing)
  }
})
