// Piezas comunes de los flujos de n8n de RETEQUE-OS (los tres generadores las usan).
// Ningún flujo guarda credenciales: usan las variables de entorno de n8n RTQ_API_URL y RTQ_N8N_TOKEN.
const api = route => `={{ $env.RTQ_API_URL }}${route}`;
const tokenHeader = { parameters: [{ name: 'x-rtq-token', value: '={{ $env.RTQ_N8N_TOKEN }}' }] };
const link = to => [{ node: to, type: 'main', index: 0 }];
const equals = (left, right, id) => ({ id, leftValue: left, rightValue: right, operator: { type: 'string', operation: 'equals' } });
const isTrue = (expr, id) => ({ id, leftValue: expr, rightValue: true, operator: { type: 'boolean', operation: 'equals' } });
const condition = (conditions, combinator = 'and') => ({ conditions: { options: { caseSensitive: true, typeValidation: 'loose' }, conditions, combinator }, options: {} });

// Constructor de flujo: lleva la cuenta de ids y posiciones de nodos
function createBuilder(prefix) {
  let x = 0;
  const nodes = [];
  const node = (name, type, typeVersion, parameters, position, extra = {}) => {
    nodes.push({ id: `${prefix}-${++x}`, name, type: `n8n-nodes-base.${type}`, typeVersion, position, parameters, ...extra });
    return name;
  };
  const post = (name, route, jsonBody, position, extra = {}, options = {}) => node(name, 'httpRequest', 4.2, {
    method: 'POST', url: api(route), sendHeaders: true, headerParameters: tokenHeader,
    sendBody: true, specifyBody: 'json', jsonBody, options,
  }, position, extra);
  return { nodes, node, post };
}

// Entrada protegida: el webhook responde por nodo (200 si el token es válido, 401 si no) y recién entonces sigue el flujo.
// Antes respondía 200 siempre y un token mal puesto parecía funcionar.
function guardedWebhook(b, { path, webhookId, next }) {
  b.node('Evento RETEQUE-OS', 'webhook', 2, { httpMethod: 'POST', path, responseMode: 'responseNode', options: {} }, [0, 300], { webhookId });
  b.node('Token válido', 'if', 2, condition([equals('={{ $json.headers["x-rtq-token"] }}', '={{ $env.RTQ_N8N_TOKEN }}', 't1')]), [220, 300]);
  b.node('Responder 200', 'respondToWebhook', 1.1, { respondWith: 'json', responseBody: '={{ JSON.stringify({ ok: true }) }}', options: { responseCode: 200 } }, [440, 240]);
  b.node('Responder 401', 'respondToWebhook', 1.1, { respondWith: 'json', responseBody: '={{ JSON.stringify({ ok: false, error: "Token de servicio inválido." }) }}', options: { responseCode: 401 } }, [440, 440]);
  return {
    'Evento RETEQUE-OS': { main: [link('Token válido')] },
    'Token válido': { main: [link('Responder 200'), link('Responder 401')] },
    'Responder 200': { main: [link(next)] },
  };
}

// Llamada a la API con reintento solo cuando sirve: error de red, tiempo agotado o 5xx.
// Un 4xx (datos inválidos, no autorizado) se repetiría igual, así que no se reintenta y va directo al aviso de fallo.
// Cada intento devuelve { statusCode, body }. Las rutas de la API recuerdan la clave de idempotencia: repetir no duplica.
function resilientPost(b, { name, route, jsonBody, position: [px, py], timeout, onOk, onFail }) {
  const options = { timeout, response: { response: { fullResponse: true, neverError: true } } };
  const attempt = (label, pos) => b.post(label, route, jsonBody, pos, { onError: 'continueRegularOutput' }, options);
  const retryable = '={{ !$json.statusCode || $json.statusCode >= 500 }}';
  const succeeded = '={{ $json.statusCode >= 200 && $json.statusCode < 300 }}';
  attempt(name, [px, py]);
  b.node(`${name}: ¿vale reintentar?`, 'if', 2, condition([isTrue(retryable, `${name}-r`)]), [px + 220, py]);
  b.node(`${name}: esperar`, 'wait', 1.1, { amount: 5, unit: 'seconds' }, [px + 440, py - 100], { webhookId: `rtq-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}` });
  attempt(`${name}: reintento`, [px + 660, py - 100]);
  b.node(`${name}: ¿salió bien?`, 'if', 2, condition([isTrue(succeeded, `${name}-s`)]), [px + 880, py]);
  return {
    [name]: { main: [link(`${name}: ¿vale reintentar?`)] },
    [`${name}: ¿vale reintentar?`]: { main: [link(`${name}: esperar`), link(`${name}: ¿salió bien?`)] },
    [`${name}: esperar`]: { main: [link(`${name}: reintento`)] },
    [`${name}: reintento`]: { main: [link(`${name}: ¿salió bien?`)] },
    [`${name}: ¿salió bien?`]: { main: [onOk ? link(onOk) : [], link(onFail)] },
  };
}

// Aviso al operador del negocio: lo manda la API (con idempotencia) al celular configurado como operador
const alertBody = '={{ JSON.stringify({ text: $json.text, idempotencyKey: $json.key }) }}';
const cleanKey = expr => `String(${expr}).replace(/[^A-Za-z0-9._:@-]/g, '_').slice(0, 100)`;

function finish(builder, { id, name, connections, settings = {} }) {
  return { id, name, nodes: builder.nodes, connections, active: false, settings: { executionOrder: 'v1', saveDataErrorExecution: 'all', saveDataSuccessExecution: 'none', ...settings }, meta: { templateCredsSetupCompleted: true }, pinData: {} };
}

module.exports = { api, tokenHeader, link, equals, isTrue, condition, createBuilder, guardedWebhook, resilientPost, alertBody, cleanKey, finish };
