// RF-01 / RF-02 / RF-03: acciones comunes de la carta (agregar rápido, abrir detalle o configurador).
import { useNavigate } from 'react-router-dom';
import { useCartStore } from '../store/cartStore';
import { useUiStore } from '../store/uiStore';
import type { Product } from '../data/catalog';
import type { Promotion } from '../data/promotions';

// Precio de un producto según la presentación elegida.
export function productUnitPrice(product: Product, presentationId?: string): number {
  const pres =
    product.presentations?.find((p) => p.id === presentationId) ?? product.presentations?.[0];
  return pres ? pres.price : product.basePrice ?? 0;
}

/** Acciones comunes de catálogo: agregar rápido, abrir detalle o configurador. */
export function useProductActions() {
  const navigate = useNavigate();
  const addItem = useCartStore((s) => s.addItem);
  const openConfigurator = useUiStore((s) => s.openConfigurator);
  const showToast = useUiStore((s) => s.showToast);

  // Agrega 1 unidad al carrito con la presentación indicada (RF-03).
  const quickAdd = (product: Product, presentationId?: string) => {
    const pres =
      product.presentations?.find((p) => p.id === presentationId) ?? product.presentations?.[0];
    if (!addItem({
      productId: product.id,
      name: product.name,
      image: product.image,
      quantity: 1,
      unitPrice: pres ? pres.price : product.basePrice ?? 0,
      selectedPresentation: pres?.label,
      selectedOptions: [],
    })) return;
    showToast({ message: `Agregado: ${product.name}`, action: 'cart' });
  };

  // Los tequeños abren su detalle; los demás productos se agregan directo.
  const openProduct = (product: Product) => {
    if (product.category === 'tequenos') {
      navigate(`/producto/${product.slug}`);
      return;
    }
    quickAdd(product);
  };

  // Agrega una promoción al carrito sin configurar.
  const addPromo = (promotion: Promotion) => {
    if (!addItem({
      productId: promotion.id,
      name: promotion.name,
      image: promotion.image,
      quantity: 1,
      unitPrice: promotion.price,
      selectedPresentation: promotion.description,
      selectedOptions: [],
    })) return;
    showToast({ message: `Agregado: ${promotion.name}`, action: 'cart' });
  };

  // Abre el configurador de la promoción (RF-02).
  const openPromo = (promotion: Promotion) => openConfigurator(promotion);

  return { quickAdd, openProduct, addPromo, openPromo };
}
