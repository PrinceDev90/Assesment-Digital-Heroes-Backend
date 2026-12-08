import { env } from "../config/env.js";

export function notFoundHandler(req, res) {
  res.status(404).json({
    error: "Not Found",
    code: "ROUTE_NOT_FOUND",
    message: `Route ${req.method} ${req.originalUrl} does not exist.`,
  });
}

// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, next) {
  const status = err.statusCode || err.status || 500;
  if (status >= 500) {
    console.error("[error]", err.message);
  }

  const isProd = env.nodeEnv === "production";
  const safeMessage =
    status >= 500 && isProd
      ? "An unexpected internal error occurred."
      : err.message || "An unexpected error occurred.";

  const body = {
    error:
      status === 503
        ? "Service Unavailable"
        : status >= 500
          ? "Internal Server Error"
          : "Request Error",
    code: err.code || (status >= 500 ? "INTERNAL_ERROR" : "REQUEST_ERROR"),
    message: safeMessage,
  };
  if (err.details) {
    body.details = err.details;
    body.errors = err.details;
  }
  res.status(status).json(body);
}
