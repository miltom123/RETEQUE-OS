// ===================================================
// MODULE: CLIENTES & NOTIFICACIONES PUSH
// Envía avisos reales a los celulares con la app instalada (Firebase Cloud Messaging, desde el servidor).
// ===================================================

    function updatePushPreview() {
      const title = document.getElementById('push-title-input').value;
      const desc = document.getElementById('push-desc-input').value;
      document.getElementById('preview-push-title').textContent = title || 'Título de Notificación';
      document.getElementById('preview-push-desc').textContent = desc || 'Cuerpo del mensaje...';
    }

    // Hora y fecha reales en el teléfono de la vista previa (zona de Perú)
    function updatePushPreviewClock() {
      const now = new Date();
      const clock = document.getElementById('push-preview-clock');
      const date = document.getElementById('push-preview-date');
      if (clock) clock.textContent = new Intl.DateTimeFormat('es-PE', { timeZone: 'America/Lima', hour: '2-digit', minute: '2-digit', hour12: false }).format(now);
      if (date) {
        const text = new Intl.DateTimeFormat('es-PE', { timeZone: 'America/Lima', weekday: 'long', day: 'numeric', month: 'long' }).format(now);
        date.textContent = text.charAt(0).toUpperCase() + text.slice(1);
      }
    }

    // Texto de una campaña del historial, sin interpretar HTML (el título lo escribe una persona)
    function pushHistoryRow(campaign) {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex; justify-content:space-between; gap:10px; padding:8px 10px; background:var(--surface-subtle); border-radius:6px;';
      const left = document.createElement('span');
      const when = new Intl.DateTimeFormat('es-PE', { timeZone: 'America/Lima', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(campaign.createdAt));
      left.textContent = `🔔 "${campaign.title}" · ${when}${campaign.createdBy ? ' · ' + campaign.createdBy : ''}`;
      const right = document.createElement('span');
      right.style.cssText = 'font-weight:600; white-space:nowrap; color:' + (campaign.failed ? 'var(--primary)' : 'var(--success)') + ';';
      right.textContent = `${campaign.sent} entregados` + (campaign.failed ? ` · ${campaign.failed} con error` : '');
      row.append(left, right);
      return row;
    }

    // Consulta al servidor si Firebase está configurado, cuántos celulares hay y las últimas campañas
    async function loadPushStatus() {
      const statusBox = document.getElementById('push-status');
      const history = document.getElementById('push-history');
      if (!statusBox || !history) return;
      updatePushPreviewClock();
      try {
        const res = await fetch('/api/push/status', { cache: 'no-store' });
        if (res.status === 401 && window.lockAdminApp) { window.lockAdminApp(); return; }
        if (res.status === 403) { statusBox.textContent = 'Solo el administrador puede enviar notificaciones.'; history.textContent = ''; return; }
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Error');
        statusBox.textContent = data.configured
          ? `Todos los celulares con la app instalada: ${data.devices}.`
          : `Firebase todavía no está configurado en el servidor: no se puede enviar. Celulares registrados: ${data.devices}.`;
        history.textContent = '';
        if (!data.campaigns.length) history.textContent = 'Todavía no enviaste ninguna notificación.';
        data.campaigns.forEach(campaign => history.appendChild(pushHistoryRow(campaign)));
      } catch {
        statusBox.textContent = 'No se pudo consultar el estado de las notificaciones.';
        history.textContent = '';
      }
    }

    // Envío real: pide confirmación porque le llega a todos los clientes con la app
    async function handleSendPush(e) {
      e.preventDefault();
      const title = document.getElementById('push-title-input').value.trim();
      const body = document.getElementById('push-desc-input').value.trim();
      const url = document.getElementById('push-target-screen').value;
      if (!window.confirm(`¿Enviar esta notificación a todos los celulares con la app?\n\n${title}\n${body}`)) return;
      const label = document.getElementById('push-send-label');
      const button = label && label.closest('button');
      if (button) button.disabled = true;
      if (label) label.textContent = 'Enviando…';
      try {
        const res = await fetch('/api/push/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title, body, url }) });
        const data = await res.json().catch(() => ({}));
        if (res.status === 401 && window.lockAdminApp) { window.lockAdminApp(); return; }
        if (!res.ok) { showToast(`⚠️ ${data.error || 'No se pudo enviar la notificación.'}`); return; }
        playAlertSound();
        showToast(`🚀 Notificación enviada: ${data.sent} entregados` + (data.failed ? `, ${data.failed} con error` : '') + '.');
        loadPushStatus();
      } catch {
        showToast('⚠️ No se pudo conectar con el servidor. Inténtalo de nuevo.');
      } finally {
        if (button) button.disabled = false;
        if (label) label.textContent = 'Enviar notificación ahora';
      }
    }

    const customersTabButton = document.querySelector('.nav-btn[data-tab="tab-customers"]');
    if (customersTabButton) customersTabButton.addEventListener('click', loadPushStatus);
    updatePushPreviewClock();

window.updatePushPreview = updatePushPreview;
window.handleSendPush = handleSendPush;
window.loadPushStatus = loadPushStatus;
