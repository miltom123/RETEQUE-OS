// RF-03 / RF-04 / RF-05: cajón del carrito; edita productos, aplica cupón, pide datos y registra el pedido.
import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { X, ShoppingBag } from 'lucide-react';
import { useCartStore } from '../../store/cartStore';
import { useCheckoutStore } from '../../store/checkoutStore';
import { useUiStore } from '../../store/uiStore';
import { buildFallbackOrderUrl, discardWhatsAppWindow, openWhatsAppOrder, prepareWhatsAppWindow } from '../../lib/whatsapp';
import { MESSAGES, isValidAddress, isValidName, isValidPeruMobile, sanitizePhoneInput } from '../../lib/validation';
import { CartItemRow } from './CartItemRow';
import { CartCustomerForm } from './CartCustomerForm';
import { CartDrawerFooter } from './CartDrawerFooter';
import { DEFAULT_TACNA_ZONE, TacnaZone } from '../../config/tacnaZones';
import { roundMoney } from '../../lib/money';
import { resetOrderAttempt, StoreUnavailableError, submitOrder, type OrderDetails } from '../../lib/orderApi';
import { useServerCoupon } from '../../hooks/useServerCoupon';

// Cajón lateral del carrito.
export const CartDrawer: React.FC = () => {
  const isOpen = useCartStore((s) => s.isCartOpen);
  const closeCart = useCartStore((s) => s.closeCart);
  const items = useCartStore((s) => s.items);
  const removeItem = useCartStore((s) => s.removeItem);
  const updateQuantity = useCartStore((s) => s.updateQuantity);
  const clearCart = useCartStore((s) => s.clearCart);
  const showToast = useUiStore((s) => s.showToast);
  const { fullName, phone, deliveryType, address, reference, generalNotes } = useCheckoutStore();

  // Estado del formulario: zona, errores, envío y pedido ya registrado.
  const [selectedZone, setSelectedZone] = useState<TacnaZone>(DEFAULT_TACNA_ZONE);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [sent, setSent] = useState(false);
  const [sending, setSending] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  // La tienda no respondió al último intento: se ofrece enviar el pedido completo por WhatsApp
  const [storeDown, setStoreDown] = useState(false);
  const [order, setOrder] = useState<{ code: string; total: number; whatsappUrl: string | null } | null>(null);
  // Cupón validado por el servidor (RF-04).
  const mode = deliveryType === 'delivery' ? 'delivery' : 'pickup';
  const coupon = useServerCoupon(items, mode, isOpen);
  const appliedCoupon = coupon.applied;

  // Bloquea el scroll del fondo y cierra con Escape
  useEffect(() => {
    if (!isOpen) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeCart();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', onKey);
    };
  }, [isOpen, closeCart]);

  useEffect(() => {
    if (items.length === 0) {
      setSent(false);
      setOrder(null);
      setSubmitError(null);
    }
  }, [items.length]);

  // Si el carrito cambia después de enviar, el código mostrado ya no corresponde: se vuelve a enviar
  useEffect(() => {
    setSent(false);
    setOrder(null);
    setStoreDown(false);
  }, [items]);

  if (!isOpen) return null;

  // Subtotal, descuento y total de referencia.
  const subtotal = roundMoney(items.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0));
  const totalCount = items.reduce((sum, item) => sum + item.quantity, 0);
  const discount = appliedCoupon ? appliedCoupon.discount : 0;
  const grandTotal = roundMoney(Math.max(0, subtotal - discount));

  // El servidor dice si el cupón aplica y cuánto descuenta; la web ya no conoce la lista de códigos
  const handleApplyCoupon = async (code: string) => {
    const res = await coupon.apply(code);
    if (res.valid) showToast({ message: `Cupón ${res.code} aplicado: -S/ ${res.discount.toFixed(2)}` });
  };

  const handleRemoveCoupon = () => {
    coupon.remove();
    showToast({ message: 'Cupón removido' });
  };

  // Datos del pedido que se envían al servidor.
  const orderDetails = (): OrderDetails => ({
    customer: { name: fullName.trim(), phone: sanitizePhoneInput(phone) },
    mode,
    address: mode === 'delivery' ? address.trim() : undefined,
    reference: mode === 'delivery' ? reference.trim() || undefined : undefined,
    notes: [generalNotes.trim(), mode === 'delivery' ? `Zona: ${selectedZone.name}` : ''].filter(Boolean).join(' · ') || undefined,
    couponCode: appliedCoupon?.code,
  });

  // Valida nombre, celular y dirección antes de enviar.
  const validate = () => {
    const errs: Record<string, string> = {};
    if (!isValidName(fullName)) errs.fullName = MESSAGES.name;
    if (!isValidPeruMobile(phone)) errs.phone = MESSAGES.phone;
    if (deliveryType === 'delivery' && !isValidAddress(address)) errs.address = MESSAGES.address;
    setErrors(errs);
    return Object.keys(errs).length === 0;
  };

  // Crea el pedido "por confirmar" con precios del servidor y abre WhatsApp solo con su código
  const handleSend = async () => {
    if (sending || !validate()) return;
    const whatsappWindow = prepareWhatsAppWindow();
    setSending(true);
    setSubmitError(null);
    setStoreDown(false);
    try {
      const result = await submitOrder(items, orderDetails());
      setOrder({ code: result.code, total: result.total, whatsappUrl: result.whatsappUrl });
      if (result.whatsappUrl) openWhatsAppOrder(whatsappWindow, result.whatsappUrl);
      else discardWhatsAppWindow(whatsappWindow);
      setSent(true);
    } catch (error) {
      discardWhatsAppWindow(whatsappWindow);
      setSubmitError(error instanceof Error ? error.message : 'No pudimos registrar tu pedido. Inténtalo de nuevo.');
      // Si la tienda no responde, el cliente igual puede pedir: el detalle va completo por WhatsApp
      if (error instanceof StoreUnavailableError) setStoreDown(true);
    } finally {
      setSending(false);
    }
  };

  // Vacía el carrito.
  const handleClear = () => {
    clearCart();
    coupon.remove();
    resetOrderAttempt();
    setSent(false);
    setOrder(null);
    setSubmitError(null);
    setStoreDown(false);
    closeCart();
    showToast({ message: 'Pedido vaciado. ¡Gracias por tu compra!' });
  };

  // Estructura del cajón: lista de productos, datos de entrega y pie con total.
  return createPortal(
    <div className="fixed inset-0 z-[9999] overflow-hidden" role="dialog" aria-modal="true" aria-label="Tu pedido">
      <div onClick={closeCart} className="absolute inset-0 bg-black/50 backdrop-blur-[3px] fade-in" />

      <div className="absolute inset-y-0 right-0 max-w-[440px] w-full bg-surface shadow-2xl flex flex-col z-10 drawer-in">
        {/* Cabecera */}
        <div className="px-5 py-4 flex items-center justify-between bg-white border-b border-line-soft text-ink">
          <div className="flex items-center gap-2">
            <ShoppingBag className="w-5 h-5" aria-hidden="true" />
            <h2 className="font-extrabold text-[17px] tracking-tight">
              Tu pedido {totalCount > 0 && <span className="font-bold text-ink-muted">({totalCount})</span>}
            </h2>
          </div>
          <button
            type="button"
            onClick={closeCart}
            className="w-8 h-8 rounded-full bg-surface-2 hover:bg-[#E3E0DA] flex items-center justify-center text-ink-soft transition-colors cursor-pointer"
            aria-label="Cerrar pedido"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Contenido */}
        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          {items.length === 0 ? (
            <div className="py-16 text-center space-y-3">
              <ShoppingBag className="w-12 h-12 text-neutral-300 mx-auto" aria-hidden="true" />
              <p className="font-bold text-neutral-800 text-sm">Tu pedido está vacío</p>
              <p className="text-xs text-neutral-500">Elige tus tequeños, pizzas o promociones favoritas de la carta.</p>
              <button
                type="button"
                onClick={closeCart}
                className="mt-2 inline-flex items-center justify-center h-10 px-[18px] rounded-[10px] bg-brand-red hover:bg-brand-red-dark text-white text-sm font-bold cursor-pointer"
              >
                Ver la carta
              </button>
            </div>
          ) : (
            <>
              <ul className="space-y-3" aria-label="Productos del pedido">
                {items.map((item) => (
                  <CartItemRow
                    key={item.lineId}
                    item={item}
                    onUpdateQuantity={updateQuantity}
                    onRemoveItem={removeItem}
                  />
                ))}
              </ul>

              <button
                type="button"
                onClick={handleClear}
                className="text-xs font-bold text-neutral-500 hover:text-[#D31728] underline underline-offset-2 cursor-pointer"
              >
                Vaciar pedido
              </button>

              <CartCustomerForm
                errors={errors}
                selectedZone={selectedZone}
                onSelectZone={setSelectedZone}
              />
            </>
          )}
        </div>

        {/* Acciones Footer */}
        {items.length > 0 && (
          <CartDrawerFooter
            subtotal={subtotal}
            discount={discount}
            grandTotal={grandTotal}
            appliedCouponCode={appliedCoupon?.code}
            onApplyCoupon={handleApplyCoupon}
            onRemoveCoupon={handleRemoveCoupon}
            couponMessage={coupon.message}
            sent={sent}
            sending={sending}
            submitError={submitError}
            fallbackUrl={storeDown ? buildFallbackOrderUrl(items, orderDetails()) : undefined}
            orderCode={order?.code}
            orderTotal={order?.total}
            whatsappUrl={order?.whatsappUrl ?? undefined}
            onSend={handleSend}
            onClear={handleClear}
          />
        )}
      </div>
    </div>,
    document.body
  );
};
