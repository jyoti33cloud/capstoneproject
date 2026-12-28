const express = require('express');

const MAX_ID = 2147483647; // Largest value of a PostgreSQL INTEGER
const ID_PARAMS = ['id', 'user_id', 'parent_id', 'documentId'];

// Express 4 ignores rejected promises, and Node then stops the whole server.
// Passing them to next() turns them into an ordinary error response.
function catchErrors(handler) {
  return (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

function isValidId(value) {
  return /^\d{1,10}$/.test(value) && Number(value) <= MAX_ID;
}

// Use in place of express.Router() so that every route is protected: a failing
// handler cannot crash the server, and malformed IDs never reach the database.
function createRouter() {
  const router = express.Router();

  for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
    const register = router[method].bind(router);
    router[method] = (path, ...handlers) => register(path, ...handlers.map(catchErrors));
  }
  for (const name of ID_PARAMS) {
    router.param(name, (_req, res, next, value) =>
      isValidId(value) ? next() : res.status(404).json({ error: 'Not found' })
    );
  }
  return router;
}

module.exports = createRouter;
