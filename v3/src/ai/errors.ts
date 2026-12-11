/** yomi 在 timeoutMs 内没等到回复（模型/工具慢，不是图片的问题） */
export class AiTimeoutError extends Error {
  readonly kind = "timeout";
}

/** yomi 本轮结束但没有文字回复（模型调用失败，原因不明，可能是图片被拒） */
export class AiNoReplyError extends Error {
  readonly kind = "no_reply";
}

const TRANSIENT = /超时|timeout|timed out|ETIMEDOUT|ECONN|EPIPE|ENOTFOUND|network|socket|连接|rate.?limit|too many requests|\b(429|500|502|503|504)\b|overloaded|unavailable|cooldown/i;
const IMAGE_REJECTION = /image|vision|图片|base64|payload|too large|frame_too_large|invalid.?params|content.?(type|block)|multimodal|unsupported/i;

/**
 * 带图回复失败后，是否值得「去掉图片再试一次」。
 * 超时 / 网络 / 5xx / 限流这类和图片无关的错误绝不重试（否则会把图剥掉，让模型谎称「没看到图」）；
 * 只有明确的图片/视觉/载荷被拒，或本轮无任何文字回复（常见于视觉输入被模型端拒绝）才退回纯文字。
 */
export function shouldRetryWithoutImages(e: unknown): boolean {
  if (e instanceof AiTimeoutError) return false;
  const msg = (e as Error)?.message ?? String(e);
  if (TRANSIENT.test(msg) && !IMAGE_REJECTION.test(msg)) return false;
  if (e instanceof AiNoReplyError) return true;
  return IMAGE_REJECTION.test(msg);
}
