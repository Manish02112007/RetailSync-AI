import express from 'express';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import {
  INITIAL_STORES,
  INITIAL_CATEGORIES,
  INITIAL_PRODUCTS,
  INITIAL_INVENTORY,
  INITIAL_RESERVATIONS,
  INITIAL_ANOMALIES,
  INITIAL_TRANSFERS,
} from './src/server/mockData.js';
import {
  generateAssistantResponse,
  generateInventoryForecast,
  optimizeShoppingTrip,
} from './src/server/geminiService.js';
import { Store, Product, InventoryItem, Reservation, InventoryAnomaly, StockTransferRequest } from './src/types.js';

// In-Memory Database State for production-quality live reactivity
let stores: Store[] = [...INITIAL_STORES];
let categories = [...INITIAL_CATEGORIES];
let products: Product[] = [...INITIAL_PRODUCTS];
let inventory: InventoryItem[] = [...INITIAL_INVENTORY];
let reservations: Reservation[] = [...INITIAL_RESERVATIONS];
let anomalies: InventoryAnomaly[] = [...INITIAL_ANOMALIES];
let transfers: StockTransferRequest[] = [...INITIAL_TRANSFERS];

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json());

  // 1. HEALTH CHECK
  app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', platform: 'RetailSync AI', timestamp: new Date().toISOString() });
  });

  // 2. STORES API
  app.get('/api/stores', (req, res) => {
    const { query, zip } = req.query;
    let filtered = [...stores];

    if (query) {
      const q = String(query).toLowerCase();
      filtered = filtered.filter(s => s.name.toLowerCase().includes(q) || s.city.toLowerCase().includes(q) || s.address.toLowerCase().includes(q));
    }

    if (zip) {
      filtered = filtered.filter(s => s.zipCode.includes(String(zip)));
    }

    res.json(filtered);
  });

  // 3. CATEGORIES & PRODUCTS API
  app.get('/api/categories', (req, res) => {
    res.json(categories);
  });

  app.get('/api/products', (req, res) => {
    const { search, categoryId, storeId } = req.query;
    let filtered = [...products];

    if (categoryId) {
      filtered = filtered.filter(p => p.categoryId === categoryId);
    }

    if (search) {
      const s = String(search).toLowerCase();
      filtered = filtered.filter(
        p => p.name.toLowerCase().includes(s) ||
             p.brand.toLowerCase().includes(s) ||
             p.description.toLowerCase().includes(s) ||
             p.tags.some(t => t.toLowerCase().includes(s))
      );
    }

    // Attach stock details if storeId is provided
    const result = filtered.map(product => {
      const storeItems = inventory.filter(i => i.productId === product.id);
      let targetItem = storeId ? storeItems.find(i => i.storeId === storeId) : null;
      if (!targetItem && storeItems.length > 0) {
        targetItem = storeItems[0];
      }

      return {
        ...product,
        inventoryDetails: storeItems,
        primaryStockStatus: targetItem ? targetItem.status : (storeItems.length > 0 ? 'IN_STOCK' : 'OUT_OF_STOCK'),
        availableQuantity: targetItem ? targetItem.quantity : storeItems.reduce((a, b) => a + b.quantity, 0),
        aisleLocation: targetItem ? `${targetItem.aisle}, ${targetItem.bay}` : 'See Store Locator',
      };
    });

    res.json(result);
  });

  // 4. INVENTORY API
  app.get('/api/inventory', (req, res) => {
    // Enrich inventory with store and product metadata
    const enriched = inventory.map(item => {
      const store = stores.find(s => s.id === item.storeId);
      const product = products.find(p => p.id === item.productId);
      return {
        ...item,
        storeName: store?.name || 'Unknown Store',
        storeCity: store?.city || '',
        productName: product?.name || 'Unknown Product',
        productSku: product?.sku || '',
        productBrand: product?.brand || '',
        productPrice: item.priceOverride || product?.price || 0,
        productImageUrl: product?.imageUrl || '',
      };
    });
    res.json(enriched);
  });

  app.get('/api/inventory/store/:storeId', (req, res) => {
    const { storeId } = req.params;
    const storeInventory = inventory
      .filter(i => i.storeId === storeId)
      .map(item => {
        const product = products.find(p => p.id === item.productId);
        return {
          ...item,
          product,
        };
      });
    res.json(storeInventory);
  });

  app.post('/api/inventory/update', (req, res) => {
    const { inventoryId, quantity, aisle, bay, shelf, priceOverride } = req.body;
    const item = inventory.find(i => i.id === inventoryId);
    if (!item) {
      return res.status(404).json({ error: 'Inventory record not found' });
    }

    if (quantity !== undefined) {
      item.quantity = Math.max(0, Number(quantity));
      if (item.quantity === 0) item.status = 'OUT_OF_STOCK';
      else if (item.quantity <= item.reorderThreshold) item.status = 'LOW_STOCK';
      else item.status = 'IN_STOCK';
    }

    if (aisle) item.aisle = aisle;
    if (bay) item.bay = bay;
    if (shelf) item.shelf = shelf;
    if (priceOverride !== undefined) item.priceOverride = priceOverride;

    item.lastRestockedAt = new Date().toISOString().replace('T', ' ').substring(0, 16);

    res.json({ success: true, updatedItem: item });
  });

  app.post('/api/inventory/seed', (req, res) => {
    stores = [...INITIAL_STORES];
    categories = [...INITIAL_CATEGORIES];
    products = [...INITIAL_PRODUCTS];
    inventory = [...INITIAL_INVENTORY];
    reservations = [...INITIAL_RESERVATIONS];
    anomalies = [...INITIAL_ANOMALIES];
    transfers = [...INITIAL_TRANSFERS];
    res.json({ success: true, message: 'RetailSync AI database re-seeded to factory default state.' });
  });

  // 5. RESERVATIONS (HOLD FOR PICKUP) API
  app.get('/api/reservations', (req, res) => {
    res.json(reservations);
  });

  app.post('/api/reservations', (req, res) => {
    const { storeId, productId, customerName, customerPhone, quantity } = req.body;
    const store = stores.find(s => s.id === storeId);
    const product = products.find(p => p.id === productId);
    const invItem = inventory.find(i => i.storeId === storeId && i.productId === productId);

    if (!invItem || invItem.quantity < (quantity || 1)) {
      return res.status(400).json({ error: 'Insufficient stock available at this store to create hold reservation.' });
    }

    // Deduct stock and increment reservedQuantity
    const qtyToHold = quantity || 1;
    invItem.quantity -= qtyToHold;
    invItem.reservedQuantity += qtyToHold;
    if (invItem.quantity === 0) invItem.status = 'OUT_OF_STOCK';
    else if (invItem.quantity <= invItem.reorderThreshold) invItem.status = 'LOW_STOCK';

    const code = `RS-${Math.floor(1000 + Math.random() * 9000)}`;
    const now = new Date();
    const startTimeStr = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + ' Today';
    const endTime = new Date(now.getTime() + 2 * 60 * 60 * 1000);
    const endTimeStr = endTime.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + ' Today';

    const newReservation: Reservation = {
      id: `res-${Date.now()}`,
      storeId,
      productId,
      userId: `user-${Math.floor(Math.random() * 1000)}`,
      customerName: customerName || 'Valued Shopper',
      customerPhone: customerPhone || '(555) 019-2831',
      quantity: qtyToHold,
      status: 'READY_FOR_PICKUP',
      code,
      pickupWindowStart: startTimeStr,
      pickupWindowEnd: endTimeStr,
      createdAt: new Date().toISOString().replace('T', ' ').substring(0, 16),
      storeName: store?.name || 'RetailSync Store',
      productName: product?.name || 'Retail Item',
      productPrice: invItem.priceOverride || product?.price || 0,
      imageUrl: product?.imageUrl || '',
      aisleInfo: `${invItem.aisle}, ${invItem.bay} (Pickup Counter Desk #1)`,
    };

    reservations.unshift(newReservation);
    res.json({ success: true, reservation: newReservation });
  });

  app.post('/api/reservations/:id/status', (req, res) => {
    const { id } = req.params;
    const { status } = req.body;
    const resv = reservations.find(r => r.id === id);
    if (!resv) {
      return res.status(404).json({ error: 'Reservation not found' });
    }

    resv.status = status;
    res.json({ success: true, reservation: resv });
  });

  // 6. ANOMALIES & AUDITS API
  app.get('/api/anomalies', (req, res) => {
    res.json(anomalies);
  });

  app.post('/api/anomalies/resolve', (req, res) => {
    const { id } = req.params;
    const { anomalyId, action } = req.body;
    const targetId = id || anomalyId;
    const anomaly = anomalies.find(a => a.id === targetId);

    if (anomaly) {
      anomaly.status = 'RESOLVED';
      res.json({ success: true, anomaly });
    } else {
      res.status(404).json({ error: 'Anomaly record not found' });
    }
  });

  // 7. STOCK TRANSFERS API
  app.get('/api/transfers', (req, res) => {
    res.json(transfers);
  });

  app.post('/api/transfers', (req, res) => {
    const { sourceStoreId, targetStoreId, productId, quantity } = req.body;
    const sourceStore = stores.find(s => s.id === sourceStoreId);
    const targetStore = stores.find(s => s.id === targetStoreId);
    const product = products.find(p => p.id === productId);

    const newTransfer: StockTransferRequest = {
      id: `tr-${Date.now()}`,
      sourceStoreId,
      sourceStoreName: sourceStore?.name || 'Source Store',
      targetStoreId,
      targetStoreName: targetStore?.name || 'Target Store',
      productId,
      productName: product?.name || 'Product',
      quantity: Number(quantity) || 10,
      status: 'IN_TRANSIT',
      requestedAt: new Date().toISOString().replace('T', ' ').substring(0, 16),
      etaHours: 1.5,
    };

    transfers.unshift(newTransfer);
    res.json({ success: true, transfer: newTransfer });
  });

  // 8. GEMINI AI ENDPOINTS
  app.post('/api/ai/assistant', async (req, res) => {
    try {
      const { userQuery, history } = req.body;
      const response = await generateAssistantResponse(userQuery || 'Hello', stores, products, inventory, history || []);
      res.json(response);
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'AI Assistant Error' });
    }
  });

  app.post('/api/ai/forecast', async (req, res) => {
    try {
      const { storeId, productId } = req.body;
      const store = stores.find(s => s.id === storeId) || stores[0];
      const product = products.find(p => p.id === productId) || products[0];
      const invItem = inventory.find(i => i.storeId === store.id && i.productId === product.id) || inventory[0];

      const forecast = await generateInventoryForecast(store, product, invItem);
      res.json(forecast);
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'AI Forecast Error' });
    }
  });

  app.post('/api/ai/optimize-trip', async (req, res) => {
    try {
      const { productIds } = req.body;
      if (!Array.isArray(productIds) || productIds.length === 0) {
        return res.status(400).json({ error: 'Please select at least 1 product for route optimization.' });
      }

      const routeResult = await optimizeShoppingTrip(productIds, stores, products, inventory);
      res.json(routeResult);
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'Route Optimizer Error' });
    }
  });

  // VITE MIDDLEWARE OR STATIC PRODUCTION SERVING
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`[RetailSync AI] Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
