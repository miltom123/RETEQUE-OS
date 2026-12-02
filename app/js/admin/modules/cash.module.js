// RF-11 / RF-12: caja registra pedidos de mostrador, que llegan al KDS, y ve las ventas del día.
(function() {
  'use strict';
  const el = id => document.getElementById(id);
  const money = value => new Intl.NumberFormat('es-PE', { style: 'currency', currency: 'PEN' }).format(value);
  const day = value => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Lima', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(value));
  const labels = { pending_confirmation: 'Web · por confirmar', new: 'Nuevo', kitchen: 'En cocina', delivery: 'En reparto', delivered: 'Entregado', cancelled: 'Cancelado' };
  let catalog = [], cart = [];
  let saving = false;
  // Calcula el total del pedido con el costo de delivery.
  function total() {
    const subtotal = cart.reduce((sum, item) => sum + Math.round(item.price * 100) * item.qty, 0);
    const fee = el('cash-mode').value === 'delivery' ? Math.round((Number(el('cash-fee').value) || 0) * 100) : 0;
    el('cash-total').textContent = money((subtotal + fee) / 100);
  }
  // Dibuja los productos agregados al pedido.
  function renderCart() {
    const container = el('cash-cart'); container.replaceChildren();
    if (!cart.length) { const empty = document.createElement('p'); empty.textContent = 'Agrega los productos del pedido.'; container.append(empty); }
    cart.forEach((item, index) => {
      const row = document.createElement('div'); row.className = 'cash-cart-row';
      const name = document.createElement('span'); name.textContent = `${item.qty} × ${item.name}`;
      const price = document.createElement('strong'); price.textContent = money(item.price * item.qty);
      const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'btn btn-outline btn-sm'; remove.textContent = 'Quitar';
      remove.setAttribute('aria-label', `Quitar ${item.name}`); remove.disabled = saving;
      remove.addEventListener('click', () => { cart.splice(index, 1); renderCart(); });
      row.append(name, price, remove); container.append(row);
    }); total();
  }
  // Carga la carta para elegir productos.
  async function loadCashCatalog() {
    if (!window.adminAuthenticated) return;
    try {
      const res = await fetch('/api/catalog', { cache: 'no-store' });
      if (!res.ok) throw new Error('No se pudo cargar la carta.');
      const data = await res.json();
      if (!window.adminAuthenticated) return;
      catalog = data.filter(product => product.stock !== false);
      const select = el('cash-product'); const previous = select.value; select.replaceChildren();
      catalog.forEach(product => { const option = document.createElement('option'); option.value = product.id;
        option.textContent = `${product.name} · ${money(product.promo ?? product.price)}`; select.append(option); });
      if (catalog.some(product => product.id === previous)) select.value = previous;
      renderCash();
    } catch (error) { el('cash-feedback').textContent = error.message; }
  }
  // Dibuja los pedidos de caja del día con sus totales.
  function renderCash() {
    const today = day(Date.now());
    const orders = window.ORDERS.filter(order => order.createdAt && !Number.isNaN(Date.parse(order.createdAt)) && day(order.createdAt) === today);
    // Un pedido web por confirmar todavía no es una venta: no suma en caja hasta que se confirme
    const sales = orders.filter(order => !['cancelled', 'pending_confirmation'].includes(order.status));
    const confirmed = sales.filter(order => order.payVerified);
    const pending = sales.filter(order => !order.payVerified);
    const summary = el('cash-summary'); summary.replaceChildren();
    [['Pedidos de hoy', sales.length], ['Pagos confirmados', money(confirmed.reduce((sum, order) => sum + Math.round(order.total * 100), 0) / 100)], ['Por cobrar / verificar', money(pending.reduce((sum, order) => sum + Math.round(order.total * 100), 0) / 100)]].forEach(([label, value]) => {
      const card = document.createElement('div'); card.className = 'history-stat';
      const title = document.createElement('span'); title.textContent = label;
      const amount = document.createElement('strong'); amount.textContent = value; card.append(title, amount); summary.append(card);
    });
    const rows = el('cash-rows'); rows.replaceChildren();
    orders.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).forEach(order => {
      const row = document.createElement('tr');
      const customer = document.createElement('td'); const id = document.createElement('strong'); id.textContent = order.id;
      const name = document.createElement('small'); name.textContent = order.customer; customer.append(id, name);
      const status = document.createElement('td'); status.textContent = labels[order.status] || order.status;
      const payment = document.createElement('small'); payment.textContent = `${order.payMethod} · ${order.payVerified ? 'Confirmado' : 'Por verificar'}`; status.append(payment);
      const amount = document.createElement('td'); amount.textContent = money(order.total);
      const action = document.createElement('td'); const button = document.createElement('button'); button.className = 'btn btn-outline btn-sm'; button.textContent = 'Ver detalle';
      button.setAttribute('aria-label', `Ver pedido ${order.id}`); button.addEventListener('click', () => window.openOrderDetailModal(order.id)); action.append(button);
      if (!order.payVerified && !['cancelled', 'pending_confirmation'].includes(order.status)) {
        const verify = document.createElement('button'); verify.className = 'btn btn-outline btn-sm'; verify.textContent = 'Confirmar pago';
        verify.setAttribute('aria-label', `Confirmar pago ${order.id}`);
        verify.addEventListener('click', async () => { verify.disabled = true; await window.verifyPayment(order.id); verify.disabled = false; }); action.append(verify);
      }
      row.append(customer, status, amount, action); rows.append(row);
    });
    if (!orders.length) { const row = document.createElement('tr'); const td = document.createElement('td'); td.colSpan = 4; td.textContent = 'Todavía no hay pedidos registrados hoy.'; row.append(td); rows.append(row); }
    el('cash-day-label').textContent = new Intl.DateTimeFormat('es-PE', { timeZone: 'America/Lima', dateStyle: 'full' }).format(new Date());
  }
  // Limpia el formulario de caja.
  function resetCashForm() {
    cart = []; el('cash-order-form').reset(); el('cash-delivery-fields').hidden = true; el('cash-address').required = false;
    el('cash-feedback').textContent = ''; renderCart(); renderCash();
  }
  window.loadCashCatalog = loadCashCatalog; window.renderCash = renderCash; window.resetCashForm = resetCashForm;
  document.addEventListener('DOMContentLoaded', () => {
    const filterName = input => input.addEventListener('input', () => { input.value = input.value.replace(/[^\p{L}\s'.-]/gu, '').replace(/\s+/g, ' ').replace(/^[\s'.-]+/, '').slice(0, 60); });
    filterName(el('cash-customer'));
    // Celular: solo números, empieza con 9 y máximo 9 dígitos (si se pega con +51, se quita el prefijo)
    el('cash-phone').addEventListener('input', event => {
      let digits = event.target.value.replace(/\D/g, ''); if (digits.length > 9 && digits.startsWith('51')) digits = digits.slice(2);
      event.target.value = digits.startsWith('9') ? digits.slice(0, 9) : '';
    });
    el('cash-refresh').addEventListener('click', async () => { await window.refreshOrders(); await loadCashCatalog(); });
    // Agrega un producto al pedido.
    el('cash-add').addEventListener('click', () => {
      const product = catalog.find(product => product.id === el('cash-product').value); const qty = Number(el('cash-qty').value);
      if (!product || !Number.isInteger(qty) || qty < 1 || qty > 99) { el('cash-feedback').textContent = 'Selecciona un producto y una cantidad de 1 a 99.'; return; }
      const existing = cart.find(item => item.productId === product.id);
      if (existing && existing.qty + qty > 99) { el('cash-feedback').textContent = 'El máximo por producto es 99.'; return; }
      if (existing) existing.qty += qty; else cart.push({ productId: product.id, name: product.name, price: Number(product.promo ?? product.price), qty });
      el('cash-feedback').textContent = ''; renderCart();
    });
    el('cash-mode').addEventListener('change', () => { const delivery = el('cash-mode').value === 'delivery'; el('cash-delivery-fields').hidden = !delivery; el('cash-address').required = delivery; total(); });
    el('cash-fee').addEventListener('input', total);
    // Valida y registra el pedido de caja.
    el('cash-order-form').addEventListener('submit', async event => {
      event.preventDefault(); if (saving || !window.adminAuthenticated) return;
      if (!/^\p{L}[\p{L}\s'.-]{2,59}$/u.test(el('cash-customer').value.trim())) { el('cash-feedback').textContent = 'El nombre del cliente solo puede llevar letras (mínimo 3).'; return; }
      if (el('cash-phone').value && !/^9\d{8}$/.test(el('cash-phone').value)) { el('cash-feedback').textContent = 'El teléfono debe tener 9 dígitos y empezar con 9.'; return; }
      if (!cart.length) { el('cash-feedback').textContent = 'Agrega al menos un producto.'; return; }
      const payload = { customer: el('cash-customer').value, phone: el('cash-phone').value, mode: el('cash-mode').value,
        payMethod: el('cash-payment').value, payVerified: el('cash-paid').checked, address: el('cash-address').value,
        deliveryFee: Number(el('cash-fee').value), notes: el('cash-notes').value, items: cart.map(item => ({ productId: item.productId, qty: item.qty })) };
      saving = true; el('cash-feedback').textContent = 'Guardando pedido…';
      const controls = Array.from(el('cash-order-form').querySelectorAll('input, select, textarea, button')); controls.forEach(control => control.disabled = true);
      try {
        const res = await fetch('/api/caja/pedidos', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
        const data = await res.json();
        if (res.status === 401) window.lockAdminApp();
        if (!res.ok) throw new Error(data.error || 'No se pudo guardar el pedido.');
        if (!window.adminAuthenticated) return;
        window.ORDERS = [data.order, ...window.ORDERS.filter(order => order.id !== data.order.id)];
        resetCashForm(); window.renderKanban(); window.saveOrdersData();
        el('cash-feedback').textContent = `Pedido ${data.order.id} registrado por ${money(data.order.total)} y enviado a cocina.`;
      } catch (error) { el('cash-feedback').textContent = error.message; }
      finally { saving = false; controls.forEach(control => control.disabled = false); renderCart(); }
    });
    renderCart();
  });
})();
