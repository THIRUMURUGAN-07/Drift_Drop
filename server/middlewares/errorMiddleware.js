export const notFoundHandler = (req, res) => {
  const isProd = process.env.NODE_ENV === 'production';
  return res.status(404).json({
    success: false,
    message: isProd ? 'Resource not found' : `Route not found: ${req.method} ${req.originalUrl}`,
    errors: [],
  });
};

export const errorHandler = (err, req, res, next) => {
  if (res.headersSent) {
    return next(err);
  }

  const isProd = process.env.NODE_ENV === 'production';
  let statusCode = err.statusCode || err.status || 500;
  let message = err.message || 'Internal server error';
  let errors = Array.isArray(err.errors) ? err.errors : [];

  if (err.type === 'entity.too.large') {
    statusCode = 413;
    message = 'Request payload exceeds the maximum allowed size';
    errors = [];
  } else if (err.name === 'CastError') {
    statusCode = 400;
    message = isProd ? 'Invalid request parameter' : `Invalid ${err.path}: ${err.value}`;
    errors = [];
  } else if (err.code === 11000) {
    statusCode = 409;
    const duplicateField = Object.keys(err.keyValue || {})[0] || 'field';
    message = `${duplicateField} is already registered`;
    errors = [{ field: duplicateField, message }];
  } else if (err.name === 'ValidationError') {
    statusCode = 400;
    message = 'Database validation failed';
    errors = isProd
      ? []
      : Object.values(err.errors).map((item) => ({
          field: item.path,
          message: item.message,
        }));
  }

  if (isProd && (statusCode === 500 || statusCode > 503)) {
    message = 'Internal server error';
    errors = [];
  }

  if (!isProd && statusCode >= 500) {
    console.error(err.stack);
  }

  return res.status(statusCode).json({
    success: false,
    message,
    errors,
  });
};
