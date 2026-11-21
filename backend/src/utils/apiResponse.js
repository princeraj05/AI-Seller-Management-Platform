/**
 * Standard API Response Helper
 */
export const successResponse = (res, statusCode = 200, message = 'Success', data = {}) => {
  return res.status(statusCode).json({
    success: true,
    message,
    data,
    ...data,
  });
};

/**
 * Safely drains an unread request stream with bounded timeout and client disconnect handling
 * before sending an error response, preventing TCP RST / ECONNABORTED in proxies.
 *
 * Enforces:
 * - Immediate response if request is already completed, ended, or destroyed.
 * - Discards incoming chunks without buffering into memory.
 * - Handles normal stream completion ('end'), client disconnect ('close'), and stream errors ('error').
 * - Idempotent response dispatch (strictly single response).
 * - Bounded 1500ms deadline with safe connection-close policy ('Connection: close' + req.destroy()).
 */
export const drainAndRespond = (req, res, statusCode, payload) => {
  if (res.headersSent) return;

  const send = (connectionClose = false) => {
    if (res.headersSent) return;
    if (connectionClose && !res.headersSent) {
      try {
        res.setHeader('Connection', 'close');
      } catch (_) {
        // Ignore if headers cannot be set
      }
    }
    res.status(statusCode).json(payload);
  };

  // 1. If request is already complete, ended, or destroyed, respond immediately
  if (!req || req.complete || req.readableEnded || req.destroyed) {
    return send(false);
  }

  let finished = false;
  let timer = null;

  const cleanup = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    req.removeListener('data', onData);
    req.removeListener('end', onEnd);
    req.removeListener('close', onClose);
    req.removeListener('error', onError);
  };

  const onEnd = () => {
    if (finished) return;
    finished = true;
    cleanup();
    send(false);
  };

  const onClose = () => {
    if (finished) return;
    finished = true;
    cleanup();
    send(true);
  };

  const onError = (_err) => {
    if (finished) return;
    finished = true;
    cleanup();
    send(true);
  };

  const onData = () => {
    // Flowing mode: discards chunks immediately without memory allocation
  };

  // Bounded timeout: 1500ms max drain window
  timer = setTimeout(() => {
    if (finished) return;
    finished = true;
    cleanup();
    // Deadline expired before stream finished: enforce safe connection-close policy
    send(true);
    try {
      req.destroy();
    } catch (_) {
      // Ignore
    }
  }, 1500);

  req.on('data', onData);
  req.on('end', onEnd);
  req.on('close', onClose);
  req.on('error', onError);
  req.resume();
};

export const errorResponse = (res, statusCode = 400, message = 'Error', errors = null, code = null) => {
  const errCode = code || (typeof errors === 'string' ? errors : null);
  const payload = {
    success: false,
    message,
    ...(errors && typeof errors === 'object' && { errors }),
    ...(errCode && { code: errCode }),
  };

  const req = res.req;
  // If this is an unconsumed multipart/form-data request stream, safely drain it before sending the error response
  if (
    req &&
    !req.complete &&
    !req.readableEnded &&
    !req.destroyed &&
    req.headers?.['content-type']?.includes('multipart/form-data')
  ) {
    return drainAndRespond(req, res, statusCode, payload);
  }

  return res.status(statusCode).json(payload);
};
