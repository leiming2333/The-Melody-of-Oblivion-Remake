function createAbortError() {
  const error = new Error('下载已取消');
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw createAbortError();
}

function isAbortError(error, signal) {
  return signal?.aborted || error?.name === 'AbortError';
}

module.exports = { createAbortError, isAbortError, throwIfAborted };
