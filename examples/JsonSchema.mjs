/* Validating posted JSON with uWS.json: a JSON Schema compiled once, checked where the body is, before any of it is
 * a JavaScript value. A body that fails costs no JSON.parse; one that passes is read for the values it needs.
 *
 *   curl -d '{"id":7,"items":[{"sku":"A1","quantity":2}]}' localhost:9001/orders   200 order 7: 2 pieces
 *   curl -d '{"id":7,"items":[]}' localhost:9001/orders                             400 /items must NOT have fewer than 1 items
 *   curl -d '{"id":7,"email":"you","items":[]}' localhost:9001/orders               400 /email must match format "email"
 *   curl -d '{"id":7,' localhost:9001/orders                                         400 must be JSON
 */

import uWS from '../dist/index.mjs';
const port = 9001;

/* Compiled once, at start: a schema with a keyword uWS.json does not support throws here, not in a request */
const isOrder = uWS.json.compile({
  type: 'object',
  required: ['id', 'items'],
  additionalProperties: false,
  properties: {
    id: { type: 'integer', minimum: 1 },
    email: { type: 'string', format: 'email' },
    note: { type: 'string', maxLength: 200 },
    items: {
      type: 'array',
      minItems: 1,
      maxItems: 100,
      items: {
        type: 'object',
        required: ['sku', 'quantity'],
        additionalProperties: false,
        properties: { sku: { type: 'string', pattern: '^[A-Z]+[0-9]+$' }, quantity: { type: 'integer', minimum: 1 } }
      }
    }
  }
});

uWS.App().post('/orders', (res, req) => {
  /* The whole body, or null when it is bigger than 64 kB */
  res.collectBody(64 * 1024, (body) => {
    if (body === null) {
      res.writeStatus('413 Payload Too Large').end();
      return;
    }

    /* Validated where the bytes are. On false, isOrder.errors holds the first failure, as Ajv reports it:
     * { instancePath, schemaPath, keyword, params, message } */
    if (!isOrder(body)) {
      const [error] = isOrder.errors;
      res.writeStatus('400 Bad Request').end(`${error.instancePath} ${error.message}`.trim());
      return;
    }

    /* Valid: only the values needed become JavaScript values (on a body below about 1 kB, get is JSON.parse) */
    const [id, items] = uWS.json.get(body, ['/id', '/items']);
    const pieces = items.reduce((sum, item) => sum + item.quantity, 0);
    res.end(`order ${id}: ${pieces} pieces`);
  });

  /* The client may go away before the body is complete */
  res.onAborted(() => {});
}).listen(port, (token) => {
  if (token) {
    console.log('Listening to port ' + port);
  } else {
    console.log('Failed to listen to port ' + port);
  }
});
