import { randomInt } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

// Use one retry budget for quota responses. Preserve SDK retries for other transient
// failures on methods the SDK already considers retryable.
export const sheetsTransportOptions = { retryConfig: { statusCodesToRetry: [[100, 199], [408, 408], [500, 599]] } };

export async function withBackoff(apiCallFn, {
    maxRetries = 5, initialDelayMs = 1000, maxDelayMs = 30000, factor = 2,
} = {}) {
    let delay = initialDelayMs;
    for (let retries = 0; ; retries++) {
        try {
            return await apiCallFn();
        } catch (error) {
            const status = Number(error.response?.status ?? error.code);
            const quota = status === 429 || /quota|rate limit|too many requests/.test(error.message ?? "");
            if (!quota || retries >= maxRetries) throw error;

            const headers = error.response?.headers;
            const retryAfter = headers?.get?.("retry-after") ?? headers?.["retry-after"];
            const retryAfterMs = retryAfter == null ? 0 : /^\d+$/.test(String(retryAfter).trim())
                ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
            if (retryAfterMs > maxDelayMs) throw error;
            const waitMs = Math.max(retryAfterMs || 0, Math.min(maxDelayMs, delay + randomInt(0, 1001)));
            console.log(`Rate limit exceeded. Retrying in ${waitMs}ms... (Attempt ${retries + 1} of ${maxRetries})`);
            await sleep(waitMs);
            delay = Math.min(delay * factor, maxDelayMs);
        }
    }
}
