// RF-02 Configurar promociones y productos: ventana por pasos (sabores, cremas, bebida, agrandar) que arma lo que va al carrito.
import React, { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { formatMoney } from '../../lib/money';
import { useCartStore } from '../../store/cartStore';
import { useCheckoutStore } from '../../store/checkoutStore';
import { buildFallbackOrderUrl, discardWhatsAppWindow, openWhatsAppOrder, prepareWhatsAppWindow } from '../../lib/whatsapp';
import { resetOrderAttempt, StoreUnavailableError, submitOrder, type OrderDetails } from '../../lib/orderApi';
import { kitchenDetails, specFromItem, type LineAddon, type LineSpec } from '../../lib/cartSpec';
import { MESSAGES, isValidAddress, isValidName, isValidPeruMobile, sanitizeFreeText, sanitizePhoneInput } from '../../lib/validation';
import { UPGRADE_REFS } from '../../data/serverRefs';
import type { PromoConfig } from '../../data/promotions';

import {
  TEQUEÑO_FLAVORS,
  PIZZA_FLAVORS,
  CREAMS,
  DRINKS,
  UPGRADES,
} from './configuratorData';
import { PizzaStep } from './steps/PizzaStep';
import { TequenosStep } from './steps/TequenosStep';
import { CreamsStep } from './steps/CreamsStep';
import { DrinksStep } from './steps/DrinksStep';
import { UpgradesStep } from './steps/UpgradesStep';
import { ConfiguratorFooter } from './ConfiguratorFooter';
import { DirectCheckoutModal } from './DirectCheckoutModal';

import type { ConfigurableItem } from '../../store/uiStore';
import type { Promotion } from '../../data/promotions';

interface ProductConfiguratorModalProps {
  isOpen: boolean;
  onClose: () => void;
  productOrPromo: ConfigurableItem;
  onOpenCartDrawer?: () => void;
  /** Oculta "Pedir por WhatsApp": en la app móvil el pedido sale del carrito con pago y programación. */
  hideBuyNow?: boolean;
}

// Distingue si lo que se configura es una promoción o un producto.
function isPromotion(item: ConfigurableItem): item is Promotion {
  return 'config' in item && typeof (item as Promotion).config === 'object';
}

export const ProductConfiguratorModal: React.FC<ProductConfiguratorModalProps> = ({
  isOpen,
  onClose,
  productOrPromo,
  onOpenCartDrawer,
  hideBuyNow = false,
}) => {
  const addItem = useCartStore((state) => state.addItem);
  const { fullName, phone, deliveryType, address, reference, generalNotes } = useCheckoutStore();

  // Qué incluye la promo (pizzas, tequeños, cremas, bebida) según su configuración.
  const isPromo = isPromotion(productOrPromo);
  const promoConfig: PromoConfig | undefined = isPromo ? productOrPromo.config : undefined;

  // Selected presentation for regular tequeños
  const [selectedPresentation, setSelectedPresentation] = useState<string>('10 unid.');
  const [quantity, setQuantity] = useState(1);

  // Reglas deterministas basadas en el modelo de datos (cero string-sniffing)
  const hasTequeños = promoConfig
    ? promoConfig.tequenos > 0
    : productOrPromo.category === 'tequenos';

  const hasPizza = promoConfig
    ? promoConfig.pizzas > 0
    : productOrPromo.category === 'pizzas';

  const targetPizzasCount = promoConfig
    ? promoConfig.pizzas
    : hasPizza
    ? 1
    : 0;

  const targetTequeños = promoConfig
    ? promoConfig.tequenos
    : hasTequeños
    ? (selectedPresentation.includes('40') ? 40 : selectedPresentation.includes('20') ? 20 : selectedPresentation.includes('5') ? 5 : 10)
    : 0;

  const targetCreams = promoConfig
    ? promoConfig.creams
    : hasTequeños
    ? 2
    : 0;

  const includesDrink = promoConfig ? promoConfig.drink : false;

  // Pizza flavor selection (array of flavor ids up to targetPizzasCount)
  const [selectedPizzaFlavors, setSelectedPizzaFlavors] = useState<string[]>(['americana']);

  // Flavors selection for tequeños
  const [flavorCounts, setFlavorCounts] = useState<Record<string, number>>({});

  // Creams selection
  const [creamCounts, setCreamCounts] = useState<Record<string, number>>({
    'mayonesa-ajo': 1,
    'salsa-tocino': 1,
  });

  // Drink selection
  const [selectedDrinkId, setSelectedDrinkId] = useState<string>('inka-cola-600');

  // Upgrades selection
  const [upgradeCounts, setUpgradeCounts] = useState<Record<string, number>>({});

  // Indicaciones para cocina (RFI-04): van al detalle del pedido, no cambian el precio
  const [kitchenNotes, setKitchenNotes] = useState('');

  // Accordion active step
  const [openSection, setOpenSection] = useState<'pizzas' | 'receta' | 'cremas' | 'bebida' | 'agranda' | ''>('receta');

  // WhatsApp checkout prompt
  const [isCheckoutModalOpen, setIsCheckoutModalOpen] = useState(false);
  const [checkoutErrors, setCheckoutErrors] = useState<Record<string, string>>({});
  const [directSending, setDirectSending] = useState(false);
  const [directError, setDirectError] = useState<string | null>(null);
  // La tienda no respondió al último intento: se ofrece enviar el pedido completo por WhatsApp
  const [directStoreDown, setDirectStoreDown] = useState(false);
  const [directOrder, setDirectOrder] = useState<{ code: string; total: number; whatsappUrl: string | null } | null>(null);

  // Bloquea el scroll del fondo y cierra con Escape mientras el modal está abierto
  useEffect(() => {
    if (!isOpen) return;
    const originalOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = originalOverflow;
      window.removeEventListener('keydown', onKey);
    };
  }, [isOpen, onClose]);

  // Sync state when productOrPromo changes
  useEffect(() => {
    if (productOrPromo) {
      if (hasPizza) {
        if (targetPizzasCount === 2) {
          setSelectedPizzaFlavors(['americana', 'peperoni']);
        } else {
          setSelectedPizzaFlavors(['americana']);
        }
        setOpenSection(hasPizza && !hasTequeños ? 'pizzas' : 'receta');
      } else {
        setOpenSection('receta');
      }

      if (hasTequeños && targetTequeños > 0) {
        if (targetTequeños === 40) {
          setFlavorCounts({ queso: 20, 'jamon-queso': 20 });
        } else if (targetTequeños === 20) {
          setFlavorCounts({ queso: 10, 'jamon-queso': 10 });
        } else if (targetTequeños === 5) {
          setFlavorCounts({ queso: 5 });
        } else {
          setFlavorCounts({ queso: 10 });
        }
      } else {
        setFlavorCounts({});
      }

      if (targetCreams === 4) {
        setCreamCounts({
          'mayonesa-ajo': 1,
          'salsa-tocino': 1,
          mayopalta: 1,
          'aji-especial': 1,
        });
      } else if (targetCreams === 3) {
        setCreamCounts({
          'mayonesa-ajo': 1,
          'salsa-tocino': 1,
          mayopalta: 1,
        });
      } else if (targetCreams === 0) {
        setCreamCounts({});
      } else {
        setCreamCounts({
          'mayonesa-ajo': 1,
          'salsa-tocino': 1,
        });
      }

      setQuantity(1);
      setUpgradeCounts({});
      setKitchenNotes('');
      setSelectedDrinkId('inka-cola-600');
    }
  }, [productOrPromo, hasPizza, hasTequeños, targetTequeños, targetCreams, targetPizzasCount]);

  // Si la ventana está cerrada no se dibuja nada.
  if (!isOpen || !productOrPromo) return null;

  // Calculo de precio base
  let calculatedBasePrice = isPromo ? productOrPromo.price : (productOrPromo.basePrice || 0);
  if (!isPromo && selectedPresentation === '20 unid.' && productOrPromo.presentations) {
    const pres20 = productOrPromo.presentations.find((p: any) => p.label.includes('20'));
    if (pres20) calculatedBasePrice = pres20.price;
  }

  // Costo extra de bebidas si aplica
  const selectedDrink = DRINKS.find((d) => d.id === selectedDrinkId);
  const drinkExtraPrice = includesDrink && selectedDrink ? selectedDrink.extraPrice : 0;

  // Costo upgrades
  const upgradesPriceTotal = Object.entries(upgradeCounts).reduce((sum, [id, count]) => {
    const upgrade = UPGRADES.find((u) => u.id === id);
    return sum + (upgrade ? upgrade.price * count : 0);
  }, 0);

  // Total por unidad y total general según lo elegido.
  const unitTotalPrice = calculatedBasePrice + drinkExtraPrice + upgradesPriceTotal;
  const grandTotalPrice = unitTotalPrice * quantity;

  // Status de selección
  const totalSelectedTequeños = Object.values(flavorCounts).reduce((a, b) => a + b, 0);
  const isFlavorsCompleted = !hasTequeños || targetTequeños === 0 || totalSelectedTequeños === targetTequeños;

  const totalSelectedCreams = Object.values(creamCounts).reduce((a, b) => a + b, 0);
  const isCreamsCompleted = totalSelectedCreams === targetCreams;

  // Flavor handlers
  const handleFlavorDelta = (flavorId: string, delta: number) => {
    setFlavorCounts((prev) => {
      const current = prev[flavorId] || 0;
      const nextVal = Math.max(0, current + delta);
      const currentTotal = Object.values(prev).reduce((a, b) => a + b, 0);

      if (delta > 0 && currentTotal >= targetTequeños) {
        return prev;
      }

      const next = { ...prev };
      if (nextVal === 0) {
        delete next[flavorId];
      } else {
        next[flavorId] = nextVal;
      }
      return next;
    });
  };

  // Creams handlers
  const handleCreamDelta = (creamId: string, delta: number) => {
    setCreamCounts((prev) => {
      const current = prev[creamId] || 0;
      const nextVal = Math.max(0, current + delta);
      const currentTotal = Object.values(prev).reduce((a, b) => a + b, 0);

      if (delta > 0 && currentTotal >= targetCreams) {
        return prev;
      }

      const next = { ...prev };
      if (nextVal === 0) {
        delete next[creamId];
      } else {
        next[creamId] = nextVal;
      }
      return next;
    });
  };

  // Upgrade handlers
  const handleUpgradeDelta = (upgradeId: string, delta: number) => {
    setUpgradeCounts((prev) => {
      const current = prev[upgradeId] || 0;
      const nextVal = Math.max(0, current + delta);
      const next = { ...prev };
      if (nextVal === 0) {
        delete next[upgradeId];
      } else {
        next[upgradeId] = nextVal;
      }
      return next;
    });
  };

  // Pizza flavor toggle handler
  const handleSelectPizzaFlavor = (flavorId: string, slotIndex: number) => {
    setSelectedPizzaFlavors((prev) => {
      const updated = [...prev];
      updated[slotIndex] = flavorId;
      return updated;
    });
  };

  const flavorsSummaryText = hasTequeños
    ? Object.entries(flavorCounts)
        .map(([id, count]) => {
          const fl = TEQUEÑO_FLAVORS.find((f) => f.id === id);
          return `${fl?.name || id} x ${count} un`;
        })
        .join(', ') || 'Pendiente de selección'
    : 'No incluye';

  const pizzasSummaryText = hasPizza
    ? selectedPizzaFlavors
        .map((id, idx) => {
          const pz = PIZZA_FLAVORS.find((f) => f.id === id);
          return `Pizza ${idx + 1}: ${pz?.name.split(' (')[0] || id}`;
        })
        .join(', ')
    : '';

  const creamsSummaryText = Object.entries(creamCounts)
    .map(([id, count]) => {
      const cr = CREAMS.find((c) => c.id === id);
      return `${cr?.name.replace(' (2 oz)', '') || id} x ${count}`;
    })
    .join(', ') || 'Pendiente de selección';

  // Lo elegido, como texto para el carrito y como línea que cotiza el servidor.
  // Sabores y cremas incluidas van a cocina como texto; bebida y agregados se cobran aparte.
  const buildLine = (): { optionsList: string[]; spec?: LineSpec } => {
    const kitchen: string[] = [];

    if (hasPizza) {
      selectedPizzaFlavors.forEach((id, idx) => {
        const pz = PIZZA_FLAVORS.find((f) => f.id === id);
        kitchen.push(`Pizza ${idx + 1}: ${pz?.name.split(' (')[0] || id}`);
      });
    }

    if (hasTequeños && targetTequeños > 0) {
      Object.entries(flavorCounts).forEach(([id, count]) => {
        const fl = TEQUEÑO_FLAVORS.find((f) => f.id === id);
        kitchen.push(`${fl?.name || id} (${count} un.)`);
      });
    }

    Object.entries(creamCounts).forEach(([id, count]) => {
      const cr = CREAMS.find((c) => c.id === id);
      kitchen.push(`${cr?.name.replace(' (2 oz)', '') || id} (x${count})`);
    });

    if (kitchenNotes.trim()) kitchen.push(`Nota: ${kitchenNotes.trim()}`);
    const optionsList = [...kitchen];
    if (includesDrink && selectedDrink) {
      optionsList.push(`Bebida: ${selectedDrink.name}`);
    }

    const addons: LineAddon[] = [];
    Object.entries(upgradeCounts).forEach(([id, count]) => {
      const up = UPGRADES.find((u) => u.id === id);
      const ref = UPGRADE_REFS[id];
      if (up && ref && count > 0) {
        optionsList.push(`+ ${count} x ${up.name}`);
        addons.push({ ...ref, qty: count });
      }
    });

    const base = specFromItem({
      productId: productOrPromo.id,
      selectedPresentation: isPromo ? undefined : selectedPresentation,
    });
    const spec: LineSpec | undefined = base && {
      ...base,
      ...(includesDrink ? { drinkId: selectedDrinkId } : {}),
      ...(addons.length > 0 ? { addons } : {}),
      details: kitchenDetails(kitchen),
    };
    return { optionsList, spec };
  };

  // "Comprar ahora": abre el formulario de datos para pedir solo este producto (RF-05).
  const handleComprarAhora = () => {
    setDirectError(null);
    setDirectStoreDown(false);
    setDirectOrder(null);
    setIsCheckoutModalOpen(true);
  };

  const directMode = deliveryType === 'delivery' ? 'delivery' : 'pickup';
  const directDetails = (): OrderDetails => ({
    customer: { name: fullName.trim(), phone: sanitizePhoneInput(phone) },
    mode: directMode,
    address: directMode === 'delivery' ? address.trim() : undefined,
    reference: directMode === 'delivery' ? reference.trim() || undefined : undefined,
    notes: generalNotes.trim() || undefined,
  });

  // Enlace de respaldo con lo elegido y los datos del formulario en ese momento
  const directFallbackUrl = () =>
    buildFallbackOrderUrl([{
      name: productOrPromo.name,
      quantity,
      unitPrice: unitTotalPrice,
      selectedPresentation: isPromo || !productOrPromo.presentations ? undefined : selectedPresentation,
      selectedOptions: buildLine().optionsList,
    }], directDetails());

  const closeDirectCheckout = () => {
    setIsCheckoutModalOpen(false);
    setDirectError(null);
    setDirectStoreDown(false);
    if (directOrder) {
      setDirectOrder(null);
      resetOrderAttempt();
      onClose();
    }
  };

  // "Comprar ahora": registra un pedido de este solo producto y abre WhatsApp con su código
  const handleModalConfirmWhatsApp = async () => {
    if (directSending) return;
    const errs: Record<string, string> = {};
    if (!isValidName(fullName)) errs.fullName = MESSAGES.name;
    if (!isValidPeruMobile(phone)) errs.phone = MESSAGES.phone;
    if (deliveryType === 'delivery' && !isValidAddress(address)) errs.address = MESSAGES.address;

    if (Object.keys(errs).length > 0) {
      setCheckoutErrors(errs);
      return;
    }
    setCheckoutErrors({});

    const { spec } = buildLine();
    if (!spec) {
      setDirectError('Este producto no se puede pedir en línea por ahora. Escríbenos por WhatsApp.');
      return;
    }

    const whatsappWindow = prepareWhatsAppWindow();
    setDirectSending(true);
    setDirectError(null);
    setDirectStoreDown(false);
    try {
      const result = await submitOrder([{ productId: productOrPromo.id, quantity, spec }], directDetails());
      setDirectOrder({ code: result.code, total: result.total, whatsappUrl: result.whatsappUrl });
      if (result.whatsappUrl) openWhatsAppOrder(whatsappWindow, result.whatsappUrl);
      else discardWhatsAppWindow(whatsappWindow);
    } catch (error) {
      discardWhatsAppWindow(whatsappWindow);
      setDirectError(error instanceof Error ? error.message : 'No pudimos registrar tu pedido. Inténtalo de nuevo.');
      // Si la tienda no responde, el cliente igual puede pedir: el detalle va completo por WhatsApp
      if (error instanceof StoreUnavailableError) setDirectStoreDown(true);
    } finally {
      setDirectSending(false);
    }
  };

  // Agrega lo configurado al carrito (RF-03).
  const handleAddToCart = () => {
    const { optionsList, spec } = buildLine();

    if (!addItem({
      productId: productOrPromo.id,
      name: productOrPromo.name,
      image: productOrPromo.image,
      quantity,
      unitPrice: unitTotalPrice,
      selectedPresentation: isPromo ? undefined : selectedPresentation,
      selectedOptions: optionsList.length > 0 ? optionsList : undefined,
      spec,
    })) return;

    onClose();
    if (onOpenCartDrawer) {
      onOpenCartDrawer();
    }
  };

  // Ventana del configurador: pasos en acordeón, resumen y pie con el total.
  return createPortal(
    <div className="fixed inset-0 z-[9999] bg-black/50 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4">
      <div className="modal-in relative bg-surface w-full max-w-[620px] max-h-[92vh] sm:max-h-[90vh] rounded-t-[18px] sm:rounded-[18px] shadow-[0_30px_80px_-20px_rgba(0,0,0,0.45)] flex flex-col overflow-hidden">
        
        {/* Sticky Header */}
        <div className="shrink-0 z-10 bg-white border-b border-line-soft px-[18px] py-3.5 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <img
              src={productOrPromo.image}
              alt={productOrPromo.name}
              className="w-[46px] h-[46px] object-cover rounded-[10px] shrink-0"
            />
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="text-[11px] font-bold uppercase tracking-[0.08em] text-brand-red whitespace-nowrap">
                  {isPromo ? 'Promo Especial' : productOrPromo.category || 'Carta'}
                </span>
                <span className="hidden sm:inline text-[11px] font-bold uppercase tracking-[0.08em] text-brand-red whitespace-nowrap">· Personaliza tu orden</span>
              </div>
              <h2 className="text-[17px] font-extrabold tracking-tight text-ink leading-tight truncate">
                {productOrPromo.name}
              </h2>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="w-[34px] h-[34px] rounded-full bg-surface-2 hover:bg-[#E3E0DA] flex items-center justify-center text-ink-soft transition-colors cursor-pointer shrink-0"
            aria-label="Cerrar modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable Content Body */}
        <div className="flex-1 min-h-0 overflow-y-auto px-[18px] py-4 space-y-2.5 [&>*]:shrink-0">
          
          {/* Description & presentation badge */}
          {productOrPromo.description && (
            <div className="bg-white border border-line-soft px-3.5 py-[11px] rounded-xl text-[13px] text-ink-soft leading-relaxed">
              <span className="font-bold text-ink">Incluye: </span>
              {productOrPromo.description}
            </div>
          )}

          {/* Regular Tequeños presentation switch (10 vs 20 unid.) */}
          {!isPromo && productOrPromo.presentations && productOrPromo.presentations.length > 1 && (
            <div className="bg-white border border-line-soft px-3.5 py-3 rounded-xl space-y-2">
              <label className="text-[13px] font-extrabold text-ink block">
                Selecciona la porción:
              </label>
              <div className="grid grid-cols-2 gap-2">
                {productOrPromo.presentations.map((pres: any) => {
                  const isSelected = selectedPresentation === pres.label;
                  return (
                    <button
                      key={pres.id}
                      type="button"
                      onClick={() => setSelectedPresentation(pres.label)}
                      className={`px-3 py-2.5 rounded-[10px] border-[1.5px] text-left flex items-center justify-between transition-all cursor-pointer ${
                        isSelected
                          ? 'border-brand-red bg-brand-red-light text-ink font-bold'
                          : 'border-line-soft hover:border-[#E0DCD5] text-ink font-bold'
                      }`}
                    >
                      <span className="text-[13px]">{pres.label}</span>
                      <span className="text-[13px] font-bold text-brand-red">{formatMoney(pres.price)}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* STEP 1: Pizzas */}
          {hasPizza && (
            <PizzaStep
              isOpen={openSection === 'pizzas'}
              onToggle={() => setOpenSection(openSection === 'pizzas' ? '' : 'pizzas')}
              targetPizzasCount={targetPizzasCount}
              pizzasSummaryText={pizzasSummaryText}
              selectedPizzaFlavors={selectedPizzaFlavors}
              onSelectFlavor={handleSelectPizzaFlavor}
            />
          )}

          {/* STEP 2: Tequeños Flavors */}
          {hasTequeños && targetTequeños > 0 && (
            <TequenosStep
              isOpen={openSection === 'receta'}
              onToggle={() => setOpenSection(openSection === 'receta' ? '' : 'receta')}
              targetTequeños={targetTequeños}
              totalSelectedTequeños={totalSelectedTequeños}
              isFlavorsCompleted={isFlavorsCompleted}
              flavorCounts={flavorCounts}
              onFlavorDelta={handleFlavorDelta}
            />
          )}

          {/* STEP 3: Cremas */}
          <CreamsStep
            isOpen={openSection === 'cremas'}
            onToggle={() => setOpenSection(openSection === 'cremas' ? '' : 'cremas')}
            targetCreams={targetCreams}
            totalSelectedCreams={totalSelectedCreams}
            isCreamsCompleted={isCreamsCompleted}
            creamCounts={creamCounts}
            onCreamDelta={handleCreamDelta}
          />

          {/* STEP 4: Drinks */}
          {includesDrink && (
            <DrinksStep
              isOpen={openSection === 'bebida'}
              onToggle={() => setOpenSection(openSection === 'bebida' ? '' : 'bebida')}
              selectedDrinkId={selectedDrinkId}
              selectedDrink={selectedDrink}
              onSelectDrink={setSelectedDrinkId}
            />
          )}

          {/* STEP 5: Upgrades */}
          <UpgradesStep
            isOpen={openSection === 'agranda'}
            onToggle={() => setOpenSection(openSection === 'agranda' ? '' : 'agranda')}
            upgradeCounts={upgradeCounts}
            onUpgradeDelta={handleUpgradeDelta}
          />

          <div className="bg-white border border-line-soft px-3.5 py-3 rounded-xl space-y-1.5">
            <label htmlFor="config-kitchen-notes" className="text-[13px] font-extrabold text-ink block">Notas para cocina</label>
            <textarea
              id="config-kitchen-notes"
              rows={2}
              maxLength={120}
              value={kitchenNotes}
              onChange={(e) => setKitchenNotes(sanitizeFreeText(e.target.value, 120))}
              placeholder="Ej. bien doraditos, cremas aparte, sin orégano…"
              className="w-full px-3 py-2 rounded-[10px] border border-line-soft text-[13px] focus:outline-none focus:border-brand-red resize-none"
            />
          </div>
        </div>

        {/* Sticky Action Bottom Bar */}
        <ConfiguratorFooter
          quantity={quantity}
          onSetQuantity={setQuantity}
          grandTotalPrice={grandTotalPrice}
          onAddToCart={handleAddToCart}
          onComprarAhora={hideBuyNow ? undefined : handleComprarAhora}
          canSubmit={isFlavorsCompleted && isCreamsCompleted}
        />

        {/* Direct WhatsApp Checkout Sub-Modal */}
        <DirectCheckoutModal
          isOpen={isCheckoutModalOpen}
          onClose={closeDirectCheckout}
          onConfirm={handleModalConfirmWhatsApp}
          sending={directSending}
          submitError={directError}
          fallbackUrl={directStoreDown ? directFallbackUrl() : undefined}
          order={directOrder}
          productName={productOrPromo.name}
          quantity={quantity}
          grandTotalPrice={grandTotalPrice}
          hasPizza={hasPizza}
          pizzasSummaryText={pizzasSummaryText}
          hasTequeños={hasTequeños}
          targetTequeños={targetTequeños}
          flavorsSummaryText={flavorsSummaryText}
          creamsSummaryText={creamsSummaryText}
          includesDrink={includesDrink}
          selectedDrinkName={selectedDrink?.name}
          errors={checkoutErrors}
        />
      </div>
    </div>,
    document.body
  );
};
