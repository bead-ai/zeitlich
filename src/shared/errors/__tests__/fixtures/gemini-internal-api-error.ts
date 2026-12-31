/** A non-JSON body is nested as a string, so the status quotes are escaped. */
const GOOGLE_INTERNAL_BODY = `{
  "error": {
    "code": 500,
    "message": "Internal error encountered.",
    "status": "INTERNAL"
  }
}
`;

export function geminiInternalApiError(): Error {
  return Object.assign(
    new Error(
      JSON.stringify({
        error: {
          message: GOOGLE_INTERNAL_BODY,
          code: 500,
          status: 'Internal Server Error',
        },
      }),
    ),
    { name: 'ApiError', status: 500 },
  );
}
