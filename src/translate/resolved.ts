/**
 * Resolved-image plumbing for the wire translators. ImageBlocks carry only an
 * attachment reference; the bytes live in the attachment service, which is
 * async I/O. Adapters resolve images BEFORE calling the (pure, synchronous)
 * translators, so the translators see {@link ResolvedImagePart}s with inline
 * base64 data.
 */

import { subscriptionError } from '../llm-error.js'
import * as llm from '@deepseek-ai/dsh-llm'
import type {
  ContentBlock,
  Message,
  RequestMessage,
} from '@deepseek-ai/dsh-llm'
import type {
  AttachmentStore,
  ImageAttachmentRef,
} from '@deepseek-ai/dsh-attachment'

/** An image block with its bytes resolved to inline base64 for the wire. */
export interface ResolvedImagePart {
  type: 'image'
  /** MIME type verified by the attachment service (e.g. `image/png`). */
  mediaType: string
  /** Base64-encoded image bytes. */
  dataBase64: string
}

/** Translator input block: a harness block, with images pre-resolved. */
export type TranslatableBlock =
  ContentBlock | ResolvedImagePart | ResolvedToolResultBlock

/** Tool results may themselves carry attachment-backed images. */
export interface ResolvedToolResultBlock {
  type: 'tool-result'
  toolCallId: string
  isError?: boolean
  content: readonly TranslatableBlock[]
}

/** The text sent ahead of images that travel outside the tool result they belong to. */
export function toolResultImagesLabel(callId: string): string {
  return `Images from tool result ${callId}:`
}

/**
 * Wires with text-only tool outputs receive images in a following user turn.
 * Defer that turn until all consecutive user messages have been processed:
 * parallel tool results can arrive in separate harness messages, and a user
 * image message must not interrupt their tool-call/output pairing.
 */
export function withToolResultImages(
  messages: readonly TranslatableMessage[],
): TranslatableMessage[] {
  const out: TranslatableMessage[] = []
  let images: TranslatableBlock[] = []
  const flush = (): void => {
    if (images.length > 0) out.push({ role: 'user', content: images })
    images = []
  }
  for (const message of messages) {
    if (message.role === 'assistant') flush()
    out.push(message)
    if (message.role === 'tool') {
      const parts = message.content.filter(
        (part): part is ResolvedImagePart =>
          part.type === 'image' && 'dataBase64' in part,
      )
      if (parts.length > 0) {
        images.push(
          {
            type: 'text',
            text: toolResultImagesLabel(String(message.toolCallId)),
          },
          ...parts,
        )
      }
    }
    for (const block of message.content) {
      if (block.type !== 'tool-result') continue
      const parts = block.content.filter(
        (part): part is ResolvedImagePart =>
          part.type === 'image' && 'dataBase64' in part,
      )
      if (parts.length > 0) {
        images.push(
          {
            type: 'text',
            text: toolResultImagesLabel(String(block.toolCallId)),
          },
          ...parts,
        )
      }
    }
  }
  flush()
  return out
}

/** Translator input message: role plus resolved blocks. */
export interface TranslatableMessage {
  role: 'system' | 'developer' | 'user' | 'assistant' | 'tool'
  content: readonly TranslatableBlock[]
  /** First-class tool result correlation in current harness messages. */
  toolCallId?: string
  /** Chat Completions correlation in imported histories. */
  tool_call_id?: string
  isError?: boolean
  /** Preserved for adapters whose provider-private replay metadata is required. */
  source?: Message['source']
}

/** A route's cap on outgoing image size; stored attachments are never changed. */
export interface ImageRequestLimit {
  /** Longest edge in pixels an image may be sent at. */
  maxEdge: number
  /** Encoded-byte target before base64 expansion. */
  maxBytes: number
  /** Re-encode stored images above this byte size even within maxEdge. */
  softBytes?: number
}

/** Execution-world read path of one image, used by offload placeholders. */
export interface ImageAccess {
  readonlyPath: string
}

/** Maps one absolute host path into the current tool execution world. */
export type HostPathMapper = (hostPath: string) => string | undefined

/**
 * Failure code a host's image-offload executor answers by replacing the oldest
 * retained images with text and retrying. Every host in our support window
 * exports the equivalent as `IMAGE_OFFLOAD_REQUIRED_CODE`, from the window floor
 * `0.1.7-rc.2` up, so this is not a newer-host path. The value is spelled out
 * rather than imported so the plugin keeps building if a host stops exporting
 * it.
 */
export const IMAGE_OFFLOAD_REQUIRED = 'IMAGE_OFFLOAD_REQUIRED'

/**
 * Whether the installed host records image offloads. Hosts that predate the
 * executor never mark images `offloaded`, so asking them to would fail every
 * later request instead of shrinking it.
 */
export function hostSupportsImageOffload(): boolean {
  const exports = llm as Record<string, unknown>
  return (
    exports['IMAGE_OFFLOAD_REQUIRED_CODE'] === IMAGE_OFFLOAD_REQUIRED &&
    typeof exports['offloadedImageText'] === 'function'
  )
}

/** Retained inline input-image lengths in the host executor's request order. */
function retainedInputImageLengths(
  messages: readonly TranslatableMessage[],
): number[] {
  const lengths: number[] = []
  const visit = (blocks: readonly TranslatableBlock[]): void => {
    for (const block of blocks) {
      if (block.type === 'image' && 'dataBase64' in block)
        lengths.push(block.dataBase64.length)
      else if (block.type === 'tool-result') visit(block.content)
    }
  }
  for (const message of messages) {
    if (message.role !== 'assistant') visit(message.content)
  }
  return lengths
}

/**
 * How many of the oldest images still sent inline must be offloaded before
 * the resolved request fits `maxBase64Bytes` of image data; zero when it fits.
 * @param messages - the resolved request, after {@link resolveImages}.
 * @param maxBase64Bytes - the route's budget for all inline image data.
 */
export function requiredImageOffloadCount(
  messages: readonly TranslatableMessage[],
  maxBase64Bytes: number,
): number {
  const lengths = retainedInputImageLengths(messages)
  let excess = lengths.reduce((sum, bytes) => sum + bytes, 0) - maxBase64Bytes
  let count = 0
  while (excess > 0 && count < lengths.length) {
    excess -= lengths[count]!
    count += 1
  }
  return count
}

/**
 * Select the oldest images after a 413 without assuming a gateway-wide cap.
 * Multiple inputs keep the newest image for one retry; a single input offloads.
 * Zero retained inputs preserve the original HTTP error.
 */
export function reactiveImageOffloadCount(
  messages: readonly TranslatableMessage[],
): number {
  const lengths = retainedInputImageLengths(messages)
  if (lengths.length <= 1) return lengths.length
  const total = lengths.reduce((sum, bytes) => sum + bytes, 0)
  const targetDrop = Math.ceil(total / 2)
  let dropped = 0
  let count = 0
  while (dropped < targetDrop && count < lengths.length - 1) {
    dropped += lengths[count]!
    count += 1
  }
  return Math.max(1, count)
}

/** Request-image target carrying every host generation's fields. */
export interface ImageRequestProjection {
  width: number
  height: number
  /** DSH 0.1.x pixel budget. */
  maxPixels: number
  /** DSH 0.1.7–0.2.2 byte target. */
  maxBytes: number
  /** Hard encoded-byte cap: the route's own limit. */
  maxImageBytes: number
  /** Preferred encoded-byte target, never above `maxImageBytes`. */
  imageTargetBytes: number
}

/**
 * The request projection for one oversized image, or undefined when it fits.
 * The route supplies positive integer limits. Oversized images are resized
 * by their long edge. Excess bytes alone request re-encoding at the original
 * dimensions, though the encoder may shrink further to meet the hard cap.
 * DSH 0.3.0-rc.1 (starting with 0.2.3-alpha.1) requires maxImageBytes and
 * imageTargetBytes. Older hosts read maxBytes and ignore the new fields.
 * @throws RangeError if a route supplies an invalid size or byte limit.
 */
export function imageRequestTarget(
  ref: { width: number; height: number; bytes?: number },
  limit: ImageRequestLimit,
): ImageRequestProjection | undefined {
  for (const value of [
    limit.maxEdge,
    limit.maxBytes,
    limit.softBytes ?? limit.maxBytes,
  ]) {
    if (!Number.isSafeInteger(value) || value <= 0)
      throw new RangeError(
        'Image request limits must be positive safe integers',
      )
  }
  const longEdge = Math.max(ref.width, ref.height)
  const maxBytes = Math.min(limit.maxBytes, limit.softBytes ?? limit.maxBytes)
  if (longEdge <= limit.maxEdge && (ref.bytes ?? 0) <= maxBytes)
    return undefined
  // Soft-byte re-encoding may keep the same size, but must never upscale it.
  const targetEdge = Math.min(limit.maxEdge, longEdge)
  const short = (edge: number): number =>
    Math.max(1, Math.floor((edge * targetEdge) / longEdge))
  const width = ref.width >= ref.height ? targetEdge : short(ref.width)
  const height = ref.width >= ref.height ? short(ref.height) : targetEdge
  return {
    width,
    height,
    maxPixels: width * height,
    maxBytes,
    maxImageBytes: limit.maxBytes,
    imageTargetBytes: maxBytes,
  }
}

/** Resolve an offloaded image's read-only path when both providers expose one. */
function offloadedImageAccess(
  attachments: AttachmentStore | undefined,
  mapHostPath: HostPathMapper | undefined,
  ref: ImageAttachmentRef,
): ImageAccess | undefined {
  if (attachments === undefined || mapHostPath === undefined) return undefined
  const resolve = (
    llm as {
      resolveImageAttachmentAccess?: (
        store: AttachmentStore,
        map: HostPathMapper,
        ref: ImageAttachmentRef,
      ) => ImageAccess | undefined
    }
  ).resolveImageAttachmentAccess
  if (typeof resolve !== 'function') return undefined
  try {
    return resolve(attachments, mapHostPath, ref)
  } catch {
    return undefined
  }
}

/**
 * Resolve every ImageBlock's attachment reference to inline base64 bytes.
 * Messages without images pass through unchanged. A request carrying an image
 * with no attachment service available fails loudly rather than silently
 * dropping the image.
 * @param messages - the request's conversation messages.
 * @param attachments - the deployment's attachment service, when mounted.
 * @param signal - cancellation for the storage reads.
 * @param limit - the route's outgoing image cap; oversized images are sent
 *   downscaled while the stored attachment and history stay untouched.
 * @param mapHostPath - optional execution-world mapping for offload placeholders.
 * @returns the same messages with image blocks resolved for the translators.
 */
export async function resolveImages(
  messages: readonly RequestMessage[],
  attachments: AttachmentStore | undefined,
  signal?: AbortSignal,
  limit?: ImageRequestLimit,
  mapHostPath?: HostPathMapper,
): Promise<readonly TranslatableMessage[]> {
  const hasRetainedImage = (block: TranslatableBlock): boolean =>
    block.type === 'image'
      ? !('offloaded' in block && block.offloaded === true)
      : block.type === 'tool-result' && block.content.some(hasRetainedImage)
  if (
    attachments === undefined &&
    messages.some((message) => message.content.some(hasRetainedImage))
  ) {
    throw subscriptionError(
      'dsh-subscriptions: the request carries an image but no attachments service is mounted; ' +
        'image input requires the harness attachment store',
      'UNSUPPORTED',
    )
  }
  const readForRequest = async (ref: ImageAttachmentRef) => {
    if (attachments === undefined)
      throw new Error('attachments service is unavailable')
    const target =
      limit === undefined ? undefined : imageRequestTarget(ref, limit)
    if (target !== undefined) {
      try {
        const version = await attachments.readImageRequest(ref, target, signal)
        return {
          data: version.data,
          mediaType: version.mediaType,
          ref: version.attachment,
        }
      } catch (error) {
        // Unsupported projection can fall back to storage. An explicit hard
        // limit failure must never resend the oversized original.
        if (
          signal?.aborted ||
          (error as { code?: unknown } | null)?.code ===
            'IMAGE_REQUEST_TOO_LARGE'
        )
          throw error
      }
    }
    const stored = await attachments.readImage(ref, signal)
    return {
      data: stored.data,
      mediaType: stored.ref.mediaType,
      ref: stored.ref,
    }
  }
  const resolveBlock = async (
    block: TranslatableBlock,
    assistant = false,
  ): Promise<TranslatableBlock[]> => {
    if (block.type === 'tool-result') {
      return [
        {
          ...block,
          content: (
            await Promise.all(block.content.map((part) => resolveBlock(part)))
          ).flat(),
        },
      ]
    }
    if (block.type !== 'image' || 'dataBase64' in block) return [block]
    if ('offloaded' in block && block.offloaded === true) {
      // The host owns omission decisions. Never restore offloaded bytes, even
      // when the original attachment is unreadable or no store is mounted.
      const format = (
        llm as {
          offloadedImageText?: (
            ref: ImageAttachmentRef,
            access?: ImageAccess,
          ) => string
        }
      ).offloadedImageText
      return [
        {
          type: 'text',
          text:
            format?.(
              block.attachment,
              offloadedImageAccess(attachments, mapHostPath, block.attachment),
            ) ??
            `[image omitted to fit request image limits; ${block.attachment.attachmentId}]`,
        },
      ]
    }
    const {
      data,
      mediaType: sentType,
      ref,
    } = await readForRequest(block.attachment)
    const { attachmentId, mediaType, bytes, width, height, name } = ref
    const image: ResolvedImagePart = {
      type: 'image',
      mediaType: sentType,
      dataBase64: Buffer.from(data).toString('base64'),
    }
    // Assistant replay metadata is indexed by content block. A helper text
    // block here would shift every later thought signature onto the wrong block.
    if (assistant) return [image]
    return [
      image,
      {
        type: 'text',
        text: `Image reference (for image_generate.referenceImages): ${JSON.stringify(
          {
            attachmentId,
            mediaType,
            bytes,
            width,
            height,
            ...(name === undefined ? {} : { name }),
          },
        )}`,
      },
    ]
  }
  return Promise.all(
    messages.map(async (message): Promise<TranslatableMessage> => ({
      role: message.role,
      ...(message.source === undefined ? {} : { source: message.source }),
      ...(message.role === 'tool'
        ? { toolCallId: message.toolCallId, isError: message.isError }
        : {}),
      content: (
        await Promise.all(
          message.content.map((block) =>
            resolveBlock(block, message.role === 'assistant'),
          ),
        )
      ).flat(),
    })),
  )
}
