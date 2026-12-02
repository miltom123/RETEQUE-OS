import { Product } from './types';

export const PASTELITOS_PRODUCTS: Product[] = [
  // ================= PASTELITOS =================
  {
    id: 'pas-queso',
    slug: 'pastelito-de-queso',
    name: 'Pastelito de Queso',
    category: 'pastelitos',
    description: 'Pastelito relleno de queso artesanal crujiente',
    image: '/assets/products/pastelitos/pastelito-queso.jpg',
    basePrice: 3.50,
  },
  {
    id: 'pas-jamon-queso',
    slug: 'pastelito-jamon-y-queso',
    name: 'Pastelito Jamón y Queso',
    category: 'pastelitos',
    description: 'Pastelito relleno de jamón seleccionado y queso derretido',
    image: '/assets/products/pastelitos/pastelito-jamon-queso.jpg',
    basePrice: 4.00,
  },
  {
    id: 'pas-pizza',
    slug: 'pastelito-pizza',
    name: 'Pastelito Pizza',
    category: 'pastelitos',
    description: 'Pastelito estilo pizza con mozarella, salsa y orégano',
    image: '/assets/products/pastelitos/pastelito-pizza.jpg',
    basePrice: 4.50,
  },
  {
    id: 'pas-pollo',
    slug: 'pastelito-pollo-deshilachado',
    name: 'Pastelito Pollo deshilachado',
    category: 'pastelitos',
    description: 'Pastelito con jugoso pollo sazonado',
    image: '/assets/products/pastelitos/pastelito-pollo.jpg',
    basePrice: 4.50,
  },
  {
    id: 'pas-carne',
    slug: 'pastelito-carne-deshilachada',
    name: 'Pastelito Carne deshilachada',
    category: 'pastelitos',
    description: 'Pastelito con carne mechada tierna y bien aderezada',
    image: '/assets/products/pastelitos/pastelito-carne.jpg',
    basePrice: 4.50,
  },

];
