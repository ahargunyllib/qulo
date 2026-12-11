import { ExplainInvalidRequest, InvalidRequest } from "@qulo/api";
import { Effect, Layer, SchemaIssue } from "effect";
import { HttpApiError } from "effect/http-api";

const toStandardIssues = SchemaIssue.makeFormatterStandardSchemaV1();

/** A body that didn't decode. Other schema errors keep their usual answer. */
const isInvalidPayload = (
  error: unknown
): error is HttpApiError.HttpApiSchemaError =>
  HttpApiError.HttpApiSchemaError.is(error) && error.kind === "Payload";

/**
 * Answers a body that doesn't decode with `InvalidRequest`: each invalid
 * value's path and a message, so a client can show it next to its field.
 */
export const layer = Layer.succeed(ExplainInvalidRequest)((httpEffect) =>
  httpEffect.pipe(
    Effect.mapError((failure) =>
      isInvalidPayload(failure)
        ? new InvalidRequest({
            issues: toStandardIssues(failure.cause.issue).issues.map(
              (issue) => ({
                path: (issue.path ?? []).map(String),
                message: issue.message,
              })
            ),
          })
        : failure
    )
  )
);
