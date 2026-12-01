import { Effect, Schema } from "effect"
import { HttpClient, HttpClientError } from "effect/http"
import { truncateText } from "./format.js"
import { DeepSeekError, request } from "./http.js"

const FetchRequest = Schema.Struct({ url: Schema.String })
const FetchResponse = Schema.Struct({
  title: Schema.optionalKey(Schema.String),
  content: Schema.String,
})

const MAX_FETCH_RESPONSE_BYTES = 5 * 1024 * 1024
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/

/** Fetches one validated URL through DeepSeek's extraction API. */
export const fetch = (
  http: HttpClient.HttpClient,
  input: {
    readonly apiKey: string
    readonly baseURL?: string
    readonly url: string
    readonly timeoutMs?: number
    readonly maxRetries?: number
    readonly maxFetchChars?: number
  },
) => {
  const invalid = validateFetchURL(input.url)
  if (invalid) {
    return Effect.fail(new DeepSeekError({ status: 0, message: invalid }))
  }

  const url = normalizeValidatedFetchURL(input.url)
  return request(
    http,
    { ...input, statusErrors: "typed" },
    "/v1/tools/fetch",
    FetchRequest,
    { url },
    FetchResponse,
    MAX_FETCH_RESPONSE_BYTES,
    input.maxRetries ?? 0,
  ).pipe(
    Effect.mapError((error) =>
      HttpClientError.isHttpClientError(error)
        ? new DeepSeekError({ status: 0, message: error.message, code: "network_error" })
        : error,
    ),
    Effect.map((response) => {
      const content = truncateText(response.content, input.maxFetchChars)
      return {
        url,
        title: response.title?.trim() ?? "",
        content,
        contentTruncated:
          input.maxFetchChars !== undefined && [...response.content].length > input.maxFetchChars,
        contentChars: [...content].length,
      }
    }),
  )
}

/** Validates the URL before permission checks and remote fetching. */
export function validateFetchURL(value: string) {
  const trimmed = value.trim()
  if (trimmed.length > 8_192) {
    return `The URL is ${trimmed.length} characters; the maximum is 8192. Use a shorter canonical URL, then retry.`
  }

  if (CONTROL_CHARS.test(trimmed)) {
    return "The URL contains control characters. Remove them and pass a clean absolute URL, then retry."
  }

  if (!URL.canParse(trimmed)) {
    return "The URL is not a valid absolute URL. Include the scheme, for example https://example.com/page, then retry."
  }

  const url = new URL(trimmed)
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return `Only http:// and https:// URLs are supported; got "${url.protocol}". Use an http(s) URL, then retry.`
  }

  if (!url.hostname) {
    return "The URL must include a host, for example https://example.com/page. Fix the URL, then retry."
  }

  if (url.username || url.password) {
    return "The URL must not include a username or password. Remove them and fetch only public URLs, then retry."
  }

  if (url.href.length > 8_192) {
    return `The URL is ${url.href.length} characters after normalization; the maximum is 8192. Shorten it, then retry.`
  }

  return undefined
}

/** Canonicalizes a URL after `validateFetchURL` has established its invariant. */
export function normalizeValidatedFetchURL(value: string) {
  return new URL(value.trim()).href
}
