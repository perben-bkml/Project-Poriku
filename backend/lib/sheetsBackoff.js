import { randomInt } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

// Use one retry budget for quota responses. Preserve SDK retries for other transient
// failures on methods the SDK already considers retryable.
export const sheetsTransportOptions = { retryConfig: { statusCodesToRetry: [[100, 199], [408, 408], [500, 599]] } };

const QUOTA_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded", "quotaExceeded",
    "RATE_LIMIT_EXCEEDED", "QUOTA_EXCEEDED"]);

function isQuotaRejection(error) {
    const status = Number(error.response?.status ?? error.code);
    if (status === 429) return true;
    if (status !== 403) return false;
    const details = error.response?.data?.error;
    return [details?.errors, details?.details, error.errors].some(entries =>
        Array.isArray(entries) && entries.some(entry => QUOTA_REASONS.has(entry?.reason)));
}

function retryAfterMs(headers) {
    const value = headers?.get?.("retry-after") ?? headers?.["retry-after"];
    if (value == null) return 0;
    const text = String(value).trim();
    if (/^\d+$/.test(text)) return Number(text) * 1000;
    return Math.max(0, Date.parse(text) - Date.now()) || 0;
}

export async function withBackoff(apiCallFn, {
    maxRetries = 5, initialDelayMs = 1000, maxDelayMs = 30000, factor = 2,
} = {}) {
    let delay = initialDelayMs;
    for (let retries = 0; ; retries++) {
        try {
            return await apiCallFn();
        } catch (error) {
            // An ambiguous failure may already have applied a structural Sheets write.
            if (!isQuotaRejection(error) || retries >= maxRetries) throw error;

            const serverDelay = retryAfterMs(error.response?.headers);
            if (serverDelay > maxDelayMs) throw error;
            const jitteredDelay = Math.min(maxDelayMs, delay + randomInt(0, 1001));
            const waitMs = Math.max(serverDelay, jitteredDelay);
            console.log(`Rate limit exceeded. Retrying in ${waitMs}ms... (Attempt ${retries + 1} of ${maxRetries})`);
            await sleep(waitMs);
            delay = Math.min(delay * factor, maxDelayMs);
        }
    }
}
