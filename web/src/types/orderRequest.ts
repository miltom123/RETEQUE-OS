// RF-07: tipo de entrega del pedido (delivery o recojo).
// ===================================================
// RETEQUEÑOS - MODALIDAD DEL PEDIDO
// El detalle del pedido lo arma y lo guarda el servidor (ver lib/orderApi.ts).
// ===================================================

export type FulfillmentType = 'delivery' | 'pickup';
