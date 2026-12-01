import { ByteSize, Cause, Duration, Effect, Option, Schema, Schedule, Stream } from "effect"
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http"

export class DeepSeekError extends Schema.TaggedError<DeepSeekError>()("DeepSeekError", {
  status: Schema.Number,
  message: Schema.String,
  code: Schema.optionalKey(Schema.String),
  retryAfter: Schema.optionalKey(Schema.Number),
}) {}

const MAX_ERROR_RESPONSE_BYTES = 64 * 1024

export function request<
  F extends Schema.Struct.Fields,
  S extends Schema.ConstraintDecoder<unknown, never>,
>(
  http: HttpClient.HttpClient,
  input: {
    readonly apiKey: string
    readonly baseURL?: string
    readonly timeoutMs?: number
    readonly statusErrors: "typed" | "http"
  },
  path: string,
  requestSchema: Schema.Struct<F> & Schema.ConstraintEncoder<unknown, never>,
  body: Schema.Struct.Type<F>,
  responseSchema: S,
  maximumResponseBytes: number,
  maxRetries: number,
): Effect.Effect<S["Type"], DeepSeekError | HttpClientError.HttpClientError> {
  return Effect.gen(function* () {
    const request = yield* HttpClientRequest.schemaBodyJson(requestSchema)(body)(
      HttpClientRequest.post(endpoint(input.baseURL ?? "https://api.deepseek.com", path)).pipe(
        HttpClientRequest.acceptJson,
        HttpClientRequest.bearerToken(input.apiKey),
      ),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new DeepSeekError({
            status: 0,
            message: `Unable to encode the DeepSeek request: ${message(cause)}. Check the plugin options, then retry.`,
            code: "invalid_request",
          }),
      ),
    )

    const client = http.pipe(
      HttpClient.transformResponse((effect) =>
        effect.pipe(Effect.timeout(Duration.millis(clampTimeout(input.timeoutMs)))),
      ),
      HttpClient.retryTransient({
        retryOn: "errors-and-responses",
        times: maxRetries,
        schedule: Schedule.exponential("500 millis").pipe(Schedule.jittered),
      }),
    )

    const response = yield* client.execute(request).pipe(
      Effect.mapError((cause) => {
        if (input.statusErrors === "http" && HttpClientError.isHttpClientError(cause)) {
          return cause
        }

        return asDeepSeekError(cause)
      }),
    )

    if (response.status >= 200 && response.status < 300) {
      return yield* decodeResponse(response, responseSchema, maximumResponseBytes)
    }

    if (input.statusErrors === "http") {
      yield* HttpClientResponse.filterStatusOk(response)
      return yield* new DeepSeekError({
        status: response.status,
        message: `DeepSeek request failed (HTTP ${response.status})`,
      })
    }

    const text = yield* readResponseBody(response, MAX_ERROR_RESPONSE_BYTES).pipe(
      Effect.orElseSucceed(() => ""),
    )
    const error = Option.getOrUndefined(decodeError(text))?.error
    const code = error?.code ?? error?.type
    const wait = retryAfter(response.headers["retry-after"])
    return yield* new DeepSeekError({
      status: response.status,
      message: error?.message ?? `DeepSeek request failed (HTTP ${response.status})`,
      ...(code === undefined ? {} : { code }),
      ...(wait === undefined ? {} : { retryAfter: wait }),
    })
  })
}

const decodeError = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({
        message: Schema.optionalKey(Schema.String),
        type: Schema.optionalKey(Schema.String),
        code: Schema.optionalKey(Schema.String),
      }),
    }),
  ),
)

const decodeResponse = Effect.fnUntraced(function* <
  S extends Schema.ConstraintDecoder<unknown, never>,
>(
  response: HttpClientResponse.HttpClientResponse,
  schema: S,
  maximumBytes: number,
): Effect.fn.Return<S["Type"], DeepSeekError> {
  const text = yield* readResponseBody(response, maximumBytes)
  return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text).pipe(
    Effect.mapError(
      (cause) =>
        new DeepSeekError({
          status: 0,
          message: `DeepSeek returned an unreadable response: ${message(cause)}. Retry; if it persists, check the plugin's baseURL and the DeepSeek service status.`,
          code: "invalid_response",
        }),
    ),
  )
})

const readResponseBody = Effect.fnUntraced(function* (
  response: HttpClientResponse.HttpClientResponse,
  maximumBytes: number,
): Effect.fn.Return<string, DeepSeekError> {
  return yield* response.stream.pipe(
    Stream.mapError(asDeepSeekError),
    Stream.limitBytes(ByteSize.bytes(maximumBytes), () =>
      Stream.fail(
        new DeepSeekError({
          status: 0,
          message: `DeepSeek response exceeds the ${maximumBytes} byte limit`,
          code: "response_too_large",
        }),
      ),
    ),
    Stream.decodeText(),
    Stream.mkString,
  )
})

function asDeepSeekError(cause: unknown) {
  if (cause instanceof DeepSeekError) {
    return cause
  }

  if (Cause.isTimeoutError(cause)) {
    return new DeepSeekError({
      status: 0,
      message: "DeepSeek request timed out",
      code: "timeout",
    })
  }

  const network = HttpClientError.isHttpClientError(cause)
  return new DeepSeekError({
    status: 0,
    message: network
      ? message(cause)
      : `DeepSeek returned an unreadable response: ${message(cause)}. Retry; if it persists, check the plugin's baseURL and the DeepSeek service status.`,
    code: network ? "network_error" : "invalid_response",
  })
}

function retryAfter(value: string | undefined) {
  const text = value?.trim()
  if (!text) {
    return undefined
  }

  const seconds = Number(text)
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds
  }

  const date = Date.parse(text)
  if (!Number.isFinite(date)) {
    return undefined
  }

  return Math.max(0, (date - Date.now()) / 1_000)
}

function clampTimeout(value: number | undefined) {
  if (value === undefined || !Number.isFinite(value)) {
    return 30_000
  }

  return Math.min(120_000, Math.max(1_000, Math.round(value)))
}

function endpoint(baseURL: string, path: string) {
  const base = baseURL.replace(/\/+$/, "").replace(/\/v1$/, "")
  return `${base}${path}`
}

function message(cause: unknown) {
  if (cause instanceof Error) {
    const text = cause.message.trim()
    if (text) {
      return text
    }

    const rendered = cause.toString().trim()
    if (rendered && rendered !== "Error") {
      return rendered
    }
  }

  const text = String(cause).trim()
  return text || "DeepSeek request failed"
}
