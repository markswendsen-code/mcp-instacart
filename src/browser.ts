/**
 * Strider Labs - Instacart Browser Automation
 *
 * Playwright-based browser automation for Instacart operations.
 */

import * as fs from "fs";
import { chromium, BrowserContext, Page } from "patchright";
import {
  saveCookies,
  saveSessionInfo,
  loadSessionInfo,
  loadEnvVarAuth,
  BROWSER_PROFILE_DIR,
  type SessionInfo,
} from "./auth.js";

const INSTACART_BASE_URL = "https://www.instacart.com";
const DEFAULT_TIMEOUT = 60000;

// Singleton persistent-context instance
let context: BrowserContext | null = null;
let page: Page | null = null;

export interface ProductResult {
  name: string;
  price: string;
  pricePerUnit?: string;
  quantity?: string;
  imageUrl?: string;
  productId?: string;
  storeName?: string;
  storeSlug?: string;
  inStock: boolean;
}

export interface StoreResult {
  name: string;
  slug?: string;
  deliveryFee?: string;
  eta?: string;
}

export interface PriceComparisonResult {
  stores: StoreResult[];
  products: ProductResult[];
  note?: string;
}

export interface CartItem {
  name: string;
  quantity: number;
  price: string;
  productId?: string;
}

export interface CartSummary {
  items: CartItem[];
  subtotal: string;
  deliveryFee?: string;
  serviceFee?: string;
  tax?: string;
  total: string;
  itemCount: number;
}

export interface OrderConfirmation {
  orderId: string;
  estimatedDelivery: string;
  total: string;
  storeName: string;
}

/**
 * Initialize browser using a persistent profile so login state survives across
 * MCP server restarts.  Set INSTACART_HEADLESS=false to show the browser window
 * (required on first run so the user can complete the login flow manually).
 */
async function initBrowser(): Promise<{ context: BrowserContext; page: Page }> {
  if (context && page) {
    return { context, page };
  }

  const headless = process.env.INSTACART_HEADLESS !== "false";

  // Ensure the profile directory exists before launching
  fs.mkdirSync(BROWSER_PROFILE_DIR, { recursive: true });

  context = await chromium.launchPersistentContext(BROWSER_PROFILE_DIR, {
    headless,
    args: [
      "--disable-blink-features=AutomationControlled",
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-web-security",
      "--disable-features=IsolateOrigins,site-per-process",
      "--disable-site-isolation-trials",
    ],
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    viewport: { width: 1280, height: 720 },
    locale: "en-US",
    timezoneId: "America/Los_Angeles",
  });

  // Inject env var auth cookies if present
  const envVarCookies = loadEnvVarAuth();
  if (envVarCookies) {
    await context.addCookies(envVarCookies);
    console.error(`[mcp-instacart] Loaded ${envVarCookies.length} auth cookie(s) from environment variables`);
  }

  page = await context.newPage();

  // Mask webdriver detection
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => false });
  });

  return { context, page };
}

/**
 * Close browser context (profile data is persisted automatically)
 */
export async function closeBrowser(): Promise<void> {
  if (context) {
    await context.close();
    context = null;
    page = null;
  }
}

/**
 * Check authentication status using positive detection: visit /account and
 * confirm the page resolves without being redirected to the login flow.
 * Falls back to trying the internal user API to retrieve the email address.
 */
export async function checkLoginStatus(): Promise<SessionInfo> {
  const usingEnvVarAuth = !!(process.env.INSTACART_AUTH_TOKEN || process.env.INSTACART_SESSION_ID);
  const { page } = await initBrowser();

  try {
    await page.goto(`${INSTACART_BASE_URL}/account`, {
      waitUntil: "domcontentloaded",
      timeout: DEFAULT_TIMEOUT,
    });
    await page.waitForTimeout(2000);

    const finalUrl = page.url();
    // Positive check: authenticated users land on /account; unauthenticated
    // users are redirected to /login or /authentication.
    const isLoggedIn =
      !finalUrl.includes("/login") && !finalUrl.includes("/authentication");

    let userEmail: string | undefined;
    if (isLoggedIn) {
      // Try the internal user API available to authenticated sessions
      try {
        const userData = await page.evaluate(async () => {
          const r = await fetch("/v3/user", { credentials: "include" });
          if (!r.ok) return null;
          return r.json();
        });
        userEmail =
          userData?.user?.email ||
          userData?.email ||
          undefined;
      } catch {
        // Non-critical — email is optional
      }

      // Fallback: look for email text in the account page
      if (!userEmail) {
        const emailEl = await page.$('[class*="email"], [data-testid*="email"]');
        if (emailEl) {
          userEmail = (await emailEl.textContent())?.trim() || undefined;
        }
      }
    }

    // Get current zip from the address selector if present
    const addressButton = await page.$('button[aria-label*="address"]');
    let zipCode: string | undefined;
    if (addressButton) {
      const addressText = await addressButton.textContent();
      const zipMatch = addressText?.match(/\d{5}/);
      zipCode = zipMatch ? zipMatch[0] : undefined;
    }

    const sessionInfo: SessionInfo = {
      isLoggedIn: isLoggedIn || usingEnvVarAuth,
      userEmail,
      lastUpdated: new Date().toISOString(),
      zipCode,
      storeName: undefined,
    };

    saveSessionInfo(sessionInfo);
    return sessionInfo;
  } catch (error) {
    throw new Error(`Failed to check login status: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Initiate login flow.
 *
 * With INSTACART_HEADLESS=false the persistent browser will be visible so the
 * user can log in directly inside it.  Subsequent runs (with headless=true)
 * will reuse the saved profile and remain authenticated.
 */
export async function initiateLogin(): Promise<{ loginUrl: string; instructions: string }> {
  const { page } = await initBrowser();
  const headless = process.env.INSTACART_HEADLESS !== "false";

  try {
    await page.goto(`${INSTACART_BASE_URL}/login`, {
      waitUntil: "domcontentloaded",
      timeout: DEFAULT_TIMEOUT,
    });

    const instructions = headless
      ? "The MCP server is running in headless mode.\n\n" +
        "To log in:\n" +
        "1. Stop the MCP server\n" +
        "2. Set INSTACART_HEADLESS=false in your MCP server config\n" +
        "3. Restart the server — a visible browser window will open\n" +
        "4. Complete the Instacart login in that window\n" +
        "5. Once logged in, revert INSTACART_HEADLESS (or remove it) and restart\n" +
        "   The login session is stored in the browser profile and will persist."
      : "A browser window has opened.\n\n" +
        "1. Complete the Instacart login in the browser window\n" +
        "2. Once logged in, run instacart_status to verify the session\n\n" +
        "Your login will be saved to the persistent browser profile so future\n" +
        "headless runs stay authenticated automatically.";

    return {
      loginUrl: `${INSTACART_BASE_URL}/login`,
      instructions,
    };
  } catch (error) {
    throw new Error(`Failed to initiate login: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Search for products on Instacart
 */
export async function searchProducts(query: string, maxResults: number = 10, storeSlug?: string): Promise<ProductResult[]> {
  const { page } = await initBrowser();

  try {
    // Generic /store/search/ often returns no results; scope to a store when we can.
    const slug = storeSlug || process.env.INSTACART_STORE;
    const searchUrl = slug
      ? `${INSTACART_BASE_URL}/store/${slug}/search/${encodeURIComponent(query)}`
      : `${INSTACART_BASE_URL}/store/search/${encodeURIComponent(query)}`;
    await page.goto(searchUrl, { waitUntil: "domcontentloaded", timeout: DEFAULT_TIMEOUT });

    // Wait for product results — covers both the new [role="region"] structure and legacy selectors
    await page.waitForSelector(
      '[role="region"][aria-label^="Results for"] li, li[data-testid^="item_list_item_items_"], [role="group"][aria-label*="product card"]',
      { timeout: 15000 }
    ).catch(() => {});

    // Give extra time for dynamic content
    await page.waitForTimeout(2000);

    // Extract product data using current Instacart DOM structure
    const products = await page.evaluate((max: number) => {
      const results: ProductResult[] = [];

      // Primary: search results region (actual search hits, not "customers also bought" carousels)
      const resultsRegion = document.querySelector('[role="region"][aria-label^="Results for"]');
      let productItems: NodeListOf<Element> | Element[] = resultsRegion
        ? resultsRegion.querySelectorAll('li')
        : document.querySelectorAll('li[data-testid^="item_list_item_items_"]:not([inert])');

      if (productItems.length === 0) {
        productItems = document.querySelectorAll('[role="group"][aria-label*="product card"]');
      }

      if (productItems.length === 0) {
        const articles = document.querySelectorAll('article');
        const matching = Array.from(articles).filter((el) => {
          const text = el.textContent || '';
          return /\$\d+\.\d{2}/.test(text) && !!el.querySelector('button[aria-label*="add" i], button[aria-label*="Add"]');
        });
        if (matching.length > 0) productItems = matching;
      }

      productItems.forEach((item, index) => {
        if (index >= max) return;
        if ((item as HTMLElement).hasAttribute?.('inert') || item.getAttribute('aria-hidden') === 'true') return;

        const itemAriaLabel = item.getAttribute('aria-label') || '';
        const isSlideWrapper = /^slide \d+ of \d+$/i.test(itemAriaLabel);

        let name = '';

        // Best source: add-button aria-label — handles two formats:
        //   New: "Add 1 pkg Product Name"  (name may contain commas)
        //   Old: "Add 1, Product Name, $X.XX"
        const addButton = item.querySelector('button[aria-label^="Add "]');
        if (addButton) {
          const lbl = addButton.getAttribute('aria-label') || '';
          const newFmt = lbl.match(/^Add \d+(?:\s+(?:pkg|item|unit|ea|ct|lb|oz|bag|box|can|jar|bottle|bunch|each))?\s+(.+)/i);
          if (newFmt) {
            name = newFmt[1].trim();
          } else {
            const parts = lbl.split(',');
            if (parts.length >= 2) name = parts[1].trim();
          }
        }

        if (!name) {
          const nameEl = item.querySelector('[data-testid*="name"], [class*="ItemName"]');
          name = nameEl?.textContent?.trim() || '';
        }

        // img alt is reliable on Instacart product cards
        if (!name) {
          const img = item.querySelector('img[data-testid="item-card-image"], img[alt]:not([alt=""])') as HTMLImageElement | null;
          if (img) name = img.getAttribute('alt') || '';
        }

        if (!name && !isSlideWrapper && itemAriaLabel) {
          name = itemAriaLabel.replace(' product card', '').trim();
        }

        // Skip brand logos and other non-product images that slipped through
        if (/\b(logo|banner|icon)\b/i.test(name)) return;

        const textContent = item.textContent || '';
        let price = '';
        const currentPriceMatch = textContent.match(/Current price:?\s*\$?([\d.]+)/i);
        const simplePriceMatch = textContent.match(/\$([\d]+\.[\d]{2})/);
        if (currentPriceMatch) price = `$${currentPriceMatch[1]}`;
        else if (simplePriceMatch) price = `$${simplePriceMatch[1]}`;

        const perUnitMatch = textContent.match(/\$([\d.]+)\s*\/?\s*(lb|oz|ct|each|ea)/i);
        const pricePerUnit = perUnitMatch ? `$${perUnitMatch[1]} / ${perUnitMatch[2]}` : undefined;

        const quantityMatch = textContent.match(/(\d+(?:\.\d+)?\s*(?:oz|lb|ct|fl oz|gal|pt|qt))/i);
        const quantity = quantityMatch ? quantityMatch[1].trim() : undefined;

        const imageEl = item.querySelector('img') as HTMLImageElement;

        let storeName: string | undefined;
        const retailerEl = item.querySelector('[data-testid*="retailer"], [aria-label="retailer"] h3');
        if (retailerEl) {
          storeName = retailerEl.textContent?.trim();
        } else {
          const parentSection = item.closest('section, [data-testid*="store"]');
          const storeNameEl = parentSection?.querySelector('h2, h3, [data-testid*="store-name"]');
          storeName = storeNameEl?.textContent?.trim();
        }

        const outOfStock = textContent.toLowerCase().includes('out of stock') ||
          textContent.toLowerCase().includes('unavailable') ||
          textContent.toLowerCase().includes('sold out');

        if (name) {
          results.push({ name, price, pricePerUnit, quantity, imageUrl: imageEl?.src || undefined, storeName, inStock: !outOfStock });
        }
      });

      return results;
    }, maxResults);

    return products;
  } catch (error) {
    throw new Error(`Failed to search products: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Add item to cart
 */
export async function addToCart(productQuery: string, quantity: number = 1, storeSlug?: string): Promise<{ success: boolean; message: string; cartCount?: number }> {
  const { page } = await initBrowser();

  try {
    // First search for the product.
    // See searchProducts() for why this needs to be store-scoped.
    const slug = storeSlug || process.env.INSTACART_STORE;
    const searchUrl = slug
      ? `${INSTACART_BASE_URL}/store/${slug}/search/${encodeURIComponent(productQuery)}`
      : `${INSTACART_BASE_URL}/store/search/${encodeURIComponent(productQuery)}`;
    await page.goto(searchUrl, { waitUntil: "domcontentloaded", timeout: DEFAULT_TIMEOUT });

    // Wait for results - modern selector uses li with data-testid, fallback to legacy
    await page.waitForSelector('li[data-testid^="item_list_item_items_"], [role="group"][aria-label*="product card"]', {
      timeout: 15000,
    });

    await page.waitForTimeout(2000);

    // Find the first "Add" button - modern Instacart uses aria-label starting with "Add "
    // Pattern: "Add 1, Banana, $0.25, each" or similar
    let addButton = await page.$('button[aria-label^="Add "]');

    // Fallback to legacy patterns if modern selector fails
    if (!addButton) {
      addButton = await page.$('button[aria-label*="Add 1"]');
    }

    if (!addButton) {
      // Last resort: look for any button containing "Add" text
      const fallbackAddButton = await page.$('button:has-text("Add")');
      if (fallbackAddButton) {
        await fallbackAddButton.click();
      } else {
        throw new Error("No products found for query or could not find Add button");
      }
    } else {
      await addButton.click();
    }

    await page.waitForTimeout(1500);

    // Verify item was actually added: wait up to 3s for a toast notification or cart count change
    const confirmed = await Promise.race([
      page.waitForSelector('[data-testid*="toast"], [class*="toast" i], [role="status"]', { timeout: 3000 })
        .then(() => true).catch(() => false),
      page.waitForSelector('button[aria-label*="View Cart"]', { timeout: 3000 })
        .then(async (btn) => {
          const label = await btn?.getAttribute('aria-label');
          return !!(label && /\d/.test(label));
        }).catch(() => false),
    ]);

    if (!confirmed) {
      // Try alternative add-to-cart selectors introduced in May 2026 redesign
      const altButton = await page.$('[data-testid*="add-to-cart"], button[aria-label*="add" i]');
      if (altButton) {
        await altButton.click();
        await page.waitForTimeout(1000);
      }
    }

    // Handle quantity if more than 1
    if (quantity > 1) {
      for (let i = 1; i < quantity; i++) {
        const incrementButton = await page.$('button[aria-label*="Increase"], button[aria-label*="increase"], button[aria-label*="Add 1 more"]');
        if (incrementButton) {
          await incrementButton.click();
          await page.waitForTimeout(500);
        }
      }
    }

    // Get current cart count from the cart button
    const cartButton = await page.$('button[aria-label*="View Cart"]');
    let cartCount: number | undefined;
    if (cartButton) {
      const cartLabel = await cartButton.getAttribute('aria-label');
      const countMatch = cartLabel?.match(/Items in cart: (\d+)/);
      cartCount = countMatch ? parseInt(countMatch[1], 10) : undefined;
    }

    return {
      success: true,
      message: `Added ${quantity}x "${productQuery}" to cart`,
      cartCount,
    };
  } catch (error) {
    throw new Error(`Failed to add to cart: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * View current cart
 */
export async function viewCart(): Promise<CartSummary> {
  const { page } = await initBrowser();

  try {
    await page.goto(`${INSTACART_BASE_URL}/store/checkout`, { waitUntil: "domcontentloaded", timeout: DEFAULT_TIMEOUT });

    // Wait for cart to load
    await page.waitForTimeout(2000);

    // Check for empty cart
    const emptyCart = await page.$('[class*="empty-cart"], [data-testid="empty-cart"], :text("Your cart is empty")');
    if (emptyCart) {
      return {
        items: [],
        subtotal: "$0.00",
        total: "$0.00",
        itemCount: 0,
      };
    }

    // Extract cart items
    const cartData = await page.evaluate(() => {
      const items: CartItem[] = [];
      const cartItems = document.querySelectorAll('[data-testid="cart-item"], [class*="CartItem"], [class*="cart-item"]');

      cartItems.forEach((item) => {
        const nameEl = item.querySelector('[data-testid="item-name"], [class*="ItemName"], .item-name');
        const priceEl = item.querySelector('[data-testid="item-price"], [class*="ItemPrice"], .item-price');
        const qtyEl = item.querySelector('[data-testid="quantity"], [class*="Quantity"], input[type="number"]');

        const name = nameEl?.textContent?.trim() || "Unknown Item";
        const price = priceEl?.textContent?.trim() || "$0.00";
        const quantity = qtyEl ? parseInt((qtyEl as HTMLInputElement).value || qtyEl.textContent || "1", 10) : 1;

        items.push({ name, quantity, price });
      });

      // Get totals
      // :text() isn't valid in native querySelector (only Playwright's own engine), throws SyntaxError here
      const subtotalEl = document.querySelector('[data-testid="subtotal"], [class*="Subtotal"]');
      const totalEl = document.querySelector('[data-testid="total"], [class*="Total"]:not([class*="Subtotal"])');
      const deliveryEl = document.querySelector('[data-testid="delivery-fee"], [class*="DeliveryFee"]');
      const serviceEl = document.querySelector('[data-testid="service-fee"], [class*="ServiceFee"]');
      const taxEl = document.querySelector('[data-testid="tax"], [class*="Tax"]');

      const extractPrice = (el: Element | null): string => {
        if (!el) return "";
        const text = el.textContent || "";
        const match = text.match(/\$[\d.]+/);
        return match ? match[0] : "";
      };

      return {
        items,
        subtotal: extractPrice(subtotalEl) || "$0.00",
        deliveryFee: extractPrice(deliveryEl) || undefined,
        serviceFee: extractPrice(serviceEl) || undefined,
        tax: extractPrice(taxEl) || undefined,
        total: extractPrice(totalEl) || "$0.00",
        itemCount: items.reduce((sum, item) => sum + item.quantity, 0),
      };
    });

    return cartData;
  } catch (error) {
    throw new Error(`Failed to view cart: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Clear cart (remove all items)
 */
export async function clearCart(): Promise<{ success: boolean; message: string }> {
  const { page } = await initBrowser();

  try {
    await page.goto(`${INSTACART_BASE_URL}/store/checkout`, { waitUntil: "domcontentloaded", timeout: DEFAULT_TIMEOUT });
    await page.waitForTimeout(2000);

    let itemsRemoved = 0;
    while (true) {
      const removeButton = await page.$('[data-testid="remove-item"], button:has-text("Remove"), [aria-label*="remove"]');
      if (!removeButton) break;

      await removeButton.click();
      await page.waitForTimeout(500);
      itemsRemoved++;

      if (itemsRemoved > 100) break;
    }

    return {
      success: true,
      message: itemsRemoved > 0 ? `Removed ${itemsRemoved} items from cart` : "Cart was already empty",
    };
  } catch (error) {
    throw new Error(`Failed to clear cart: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Preview order (get order summary without placing)
 */
export async function previewOrder(): Promise<{
  canPlace: boolean;
  summary: CartSummary;
  deliveryWindow?: string;
  address?: string;
  issues?: string[];
}> {
  const { page } = await initBrowser();

  try {
    await page.goto(`${INSTACART_BASE_URL}/store/checkout`, { waitUntil: "domcontentloaded", timeout: DEFAULT_TIMEOUT });
    await page.waitForTimeout(2000);

    const cart = await viewCart();
    const issues: string[] = [];

    const loginRequired = await page.$('[data-testid="login-prompt"], button:has-text("Log in to checkout")');
    if (loginRequired) {
      issues.push("Login required to place order");
    }

    const paymentRequired = await page.$('[data-testid="add-payment"], :text("Add payment method")');
    if (paymentRequired) {
      issues.push("Payment method required");
    }

    const addressRequired = await page.$('[data-testid="add-address"], :text("Add delivery address")');
    if (addressRequired) {
      issues.push("Delivery address required");
    }

    const deliveryEl = await page.$('[data-testid="delivery-window"], [class*="DeliveryWindow"]');
    const deliveryWindow = deliveryEl ? await deliveryEl.textContent() : undefined;

    const addressEl = await page.$('[data-testid="delivery-address"], [class*="DeliveryAddress"]');
    const address = addressEl ? await addressEl.textContent() : undefined;

    const canPlace = issues.length === 0 && cart.itemCount > 0;

    return {
      canPlace,
      summary: cart,
      deliveryWindow: deliveryWindow?.trim(),
      address: address?.trim(),
      issues: issues.length > 0 ? issues : undefined,
    };
  } catch (error) {
    throw new Error(`Failed to preview order: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Place order (requires explicit confirmation)
 */
export async function placeOrder(confirmPlacement: boolean): Promise<OrderConfirmation | { requiresConfirmation: true; preview: Awaited<ReturnType<typeof previewOrder>> }> {
  if (!confirmPlacement) {
    const preview = await previewOrder();
    return {
      requiresConfirmation: true,
      preview,
    };
  }

  const { page } = await initBrowser();

  try {
    await page.goto(`${INSTACART_BASE_URL}/store/checkout`, { waitUntil: "domcontentloaded", timeout: DEFAULT_TIMEOUT });
    await page.waitForTimeout(2000);

    const preview = await previewOrder();
    if (!preview.canPlace) {
      throw new Error(`Cannot place order: ${preview.issues?.join(", ") || "Unknown issue"}`);
    }

    const placeOrderButton = await page.$(
      '[data-testid="place-order"], button:has-text("Place order"), button:has-text("Submit order")'
    );

    if (!placeOrderButton) {
      throw new Error("Could not find place order button");
    }

    await placeOrderButton.click();

    await page.waitForURL(/\/orders\/|\/confirmation/, { timeout: 30000 });
    await page.waitForTimeout(2000);

    const confirmation = await page.evaluate(() => {
      const orderIdEl = document.querySelector('[data-testid="order-id"], [class*="OrderId"]');
      const deliveryEl = document.querySelector('[data-testid="estimated-delivery"], [class*="EstimatedDelivery"]');
      const totalEl = document.querySelector('[data-testid="order-total"], [class*="OrderTotal"]');
      const storeEl = document.querySelector('[data-testid="store-name"], [class*="StoreName"]');

      return {
        orderId: orderIdEl?.textContent?.trim() || "Unknown",
        estimatedDelivery: deliveryEl?.textContent?.trim() || "Unknown",
        total: totalEl?.textContent?.trim() || "Unknown",
        storeName: storeEl?.textContent?.trim() || "Unknown",
      };
    });

    return confirmation;
  } catch (error) {
    throw new Error(`Failed to place order: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Set delivery address/zip code
 */
export async function setDeliveryAddress(address: string): Promise<{ success: boolean; message: string }> {
  const { page } = await initBrowser();

  try {
    await page.goto(INSTACART_BASE_URL, { waitUntil: "domcontentloaded", timeout: DEFAULT_TIMEOUT });
    await page.waitForTimeout(2000);

    // Click the address/location picker to open the modal
    const triggerEl = await page.$(
      '[data-testid="address-selector"], [aria-label*="delivery address"], [aria-label*="location" i], button[aria-label*="zip" i], [class*="AddressSelector"], button:has-text("Enter zip code"), button:has-text("zip")'
    );
    if (triggerEl) {
      await triggerEl.click({ force: true });
      await page.waitForTimeout(800);
    }

    // Wait for address input to become visible (may be inside a modal)
    const inputSelector =
      'input[placeholder*="address" i], input[placeholder*="zip" i], input[data-testid="address-input"], input[id*="address" i], input[autocomplete*="postal" i]';

    let addressInput = await page.waitForSelector(inputSelector, { timeout: 8000, state: 'visible' }).catch(() => null);

    if (!addressInput) {
      // Last resort: any visible text input in an open dialog
      addressInput = await page.$('dialog input[type="text"], [role="dialog"] input[type="text"]');
    }

    if (!addressInput) {
      throw new Error("Could not find address input field — the address picker may not have opened");
    }

    await addressInput.click({ force: true });
    await addressInput.fill(address);
    await page.waitForTimeout(800);

    // Click suggestion if it appears, otherwise press Enter
    const suggestionSelector =
      '[data-testid="address-suggestion"], [class*="AddressSuggestion"], [data-testid*="suggestion"], li[role="option"]';
    const suggestion = await page.waitForSelector(suggestionSelector, { timeout: 3000 }).catch(() => null);

    if (suggestion) {
      await suggestion.click();
    } else {
      await addressInput.press("Enter");
    }

    await page.waitForTimeout(1500);

    return {
      success: true,
      message: `Delivery address set to: ${address}`,
    };
  } catch (error) {
    throw new Error(`Failed to set delivery address: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Get available stores for current location, including store slugs for per-store search.
 */
export async function getAvailableStores(): Promise<StoreResult[]> {
  const { page } = await initBrowser();

  try {
    await page.goto(`${INSTACART_BASE_URL}/store`, { waitUntil: "domcontentloaded", timeout: DEFAULT_TIMEOUT });
    await page.waitForTimeout(3000);

    const stores = await page.evaluate(() => {
      const results: { name: string; slug?: string; deliveryFee?: string; eta?: string }[] = [];
      const JUNK_NAMES = new Set(['retailer', 'store', 'unknown store', 'shop']);

      let retailerElements = document.querySelectorAll('[data-testid*="store"], [data-testid*="retailer"]');
      if (retailerElements.length === 0) retailerElements = document.querySelectorAll('[role="group"][aria-label="retailer"]');
      if (retailerElements.length === 0) retailerElements = document.querySelectorAll('a[href*="/store/"]');
      if (retailerElements.length === 0) retailerElements = document.querySelectorAll('a[href*="/store/"][aria-label]');

      retailerElements.forEach((el) => {
        let name = '';

        const headingEl = el.querySelector('h2, h3, h4, [data-testid*="name"]');
        if (headingEl) name = headingEl.textContent?.trim() || '';
        if (!name) name = el.getAttribute('aria-label') || el.getAttribute('title') || '';
        if (!name && el.textContent) {
          name = el.textContent.trim().split('\n')[0].trim().substring(0, 50);
        }

        // Replace junk names with placeholder — will be filled from slug below
        if (!name || JUNK_NAMES.has(name.toLowerCase())) name = '_from_slug';

        // Extract store slug from the href of this element or its nearest anchor
        let slug: string | undefined;
        const anchor = el.tagName === 'A' ? el as HTMLAnchorElement : el.querySelector('a[href*="/store/"]') as HTMLAnchorElement | null;
        if (anchor) {
          const slugMatch = anchor.getAttribute('href')?.match(/\/store\/([^\/\?#]+)/);
          const EXCLUDED_SEGMENTS = new Set(['search', 'checkout', 'account', 'settings', 'help', 'browse']);
          if (slugMatch && !EXCLUDED_SEGMENTS.has(slugMatch[1])) slug = slugMatch[1];
        }

        if (name === '_from_slug') {
          name = slug ? slug.replace(/-/g, ' ').replace(/\b\w/g, (c: string) => c.toUpperCase()) : '';
        }

        if (!name) return;

        const allText = el.textContent || '';

        const etaMatch = allText.match(/Delivery by (\d{1,2}:\d{2}\s*[ap]m)/i) ||
          allText.match(/(\d{1,2}:\d{2}\s*[ap]m)/i) ||
          allText.match(/(in \d+ min)/i);
        const eta = etaMatch ? etaMatch[1] : undefined;

        const distanceMatch = allText.match(/([\d.]+\s*mi)/i);
        const distance = distanceMatch ? distanceMatch[1] : undefined;

        const feeMatch = allText.match(/(\$[\d.]+)\s*delivery/i) ||
          allText.match(/delivery[:\s]*(\$[\d.]+)/i) ||
          allText.match(/Free delivery/i);
        const deliveryFee = feeMatch
          ? (feeMatch[0].toLowerCase().includes('free') ? 'Free' : feeMatch[1])
          : undefined;

        results.push({ name, slug, deliveryFee, eta: eta ? `${eta}${distance ? ` • ${distance}` : ''}` : (distance || undefined) });
      });

      // Deduplicate by slug (more stable than name)
      const seen = new Set<string>();
      return results.filter((store) => {
        const key = store.slug || store.name;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    });

    return stores;
  } catch (error) {
    throw new Error(`Failed to get available stores: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Search for products within a specific store by its URL slug.
 * Uses the store-specific search URL: instacart.com/store/<slug>/search/<query>
 */
export async function searchProductsInStore(query: string, storeSlug: string, maxResults: number = 10): Promise<ProductResult[]> {
  const { page } = await initBrowser();

  try {
    const searchUrl = `${INSTACART_BASE_URL}/store/${storeSlug}/search/${encodeURIComponent(query)}`;
    await page.goto(searchUrl, { waitUntil: "domcontentloaded", timeout: DEFAULT_TIMEOUT });

    // 5 s timeout: called once per store in a loop; 15 s × N stores compounds too slowly
    await page.waitForSelector(
      '[role="region"][aria-label^="Results for"] li, li[data-testid^="item_list_item_items_"]',
      { timeout: 5000 }
    ).catch(() => {});

    await page.waitForTimeout(2000);

    const storeName = storeSlug.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

    const products = await page.evaluate((args: { max: number; slug: string; storeName: string }) => {
      const results: ProductResult[] = [];

      const resultsRegion = document.querySelector('[role="region"][aria-label^="Results for"]');
      let productItems: NodeListOf<Element> | Element[] = resultsRegion
        ? resultsRegion.querySelectorAll('li')
        : document.querySelectorAll('li[data-testid^="item_list_item_items_"]:not([inert])');

      if (productItems.length === 0) productItems = document.querySelectorAll('[role="group"][aria-label*="product card"]');
      if (productItems.length === 0) {
        const articles = document.querySelectorAll('article');
        const matching = Array.from(articles).filter((el) => {
          const text = el.textContent || '';
          return /\$\d+\.\d{2}/.test(text) && !!el.querySelector('button[aria-label*="add" i]');
        });
        if (matching.length > 0) productItems = matching;
      }

      productItems.forEach((item, index) => {
        if (index >= args.max) return;
        if ((item as HTMLElement).hasAttribute?.('inert') || item.getAttribute('aria-hidden') === 'true') return;

        const itemAriaLabel = item.getAttribute('aria-label') || '';
        const isSlideWrapper = /^slide \d+ of \d+$/i.test(itemAriaLabel);

        let name = '';

        const addButton = item.querySelector('button[aria-label^="Add "]');
        if (addButton) {
          const lbl = addButton.getAttribute('aria-label') || '';
          const newFmt = lbl.match(/^Add \d+(?:\s+(?:pkg|item|unit|ea|ct|lb|oz|bag|box|can|jar|bottle|bunch|each))?\s+(.+)/i);
          if (newFmt) {
            name = newFmt[1].trim();
          } else {
            const parts = lbl.split(',');
            if (parts.length >= 2) name = parts[1].trim();
          }
        }

        if (!name) {
          const nameEl = item.querySelector('[data-testid*="name"], [data-testid*="title"], [class*="ItemName"], [class*="item-name"]');
          name = nameEl?.textContent?.trim() || '';
        }

        if (!name) {
          const img = item.querySelector('img[data-testid="item-card-image"], img[alt]:not([alt=""])') as HTMLImageElement | null;
          if (img) name = img.getAttribute('alt') || '';
        }

        if (!name && !isSlideWrapper && itemAriaLabel) {
          name = itemAriaLabel.replace(' product card', '').trim();
        }

        if (/\b(logo|banner|icon)\b/i.test(name)) return;

        const textContent = item.textContent || '';
        let price = '';
        const currentPriceMatch = textContent.match(/Current price:?\s*\$?([\d.]+)/i);
        const simplePriceMatch = textContent.match(/\$([\d]+\.[\d]{2})/);
        if (currentPriceMatch) price = `$${currentPriceMatch[1]}`;
        else if (simplePriceMatch) price = `$${simplePriceMatch[1]}`;

        const perUnitMatch = textContent.match(/\$([\d.]+)\s*\/?\s*(lb|oz|ct|each|ea)/i);
        const pricePerUnit = perUnitMatch ? `$${perUnitMatch[1]} / ${perUnitMatch[2]}` : undefined;

        const quantityMatch = textContent.match(/(\d+(?:\.\d+)?\s*(?:oz|lb|ct|fl oz|gal|pt|qt))/i);
        const quantity = quantityMatch ? quantityMatch[1].trim() : undefined;

        const imageEl = item.querySelector('img') as HTMLImageElement;

        const outOfStock = textContent.toLowerCase().includes('out of stock') ||
          textContent.toLowerCase().includes('unavailable') ||
          textContent.toLowerCase().includes('sold out');

        if (name) {
          results.push({ name, price, pricePerUnit, quantity, imageUrl: imageEl?.src || undefined, storeName: args.storeName, storeSlug: args.slug, inStock: !outOfStock });
        }
      });

      return results;
    }, { max: maxResults, slug: storeSlug, storeName });

    return products;
  } catch (error) {
    throw new Error(`Failed to search in store ${storeSlug}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Compare prices for a product across all available stores.
 * Returns results sorted cheapest-first with store name and slug on each result.
 */
export async function compareProductPrices(query: string, maxResultsPerStore: number = 3): Promise<PriceComparisonResult> {
  const stores = await getAvailableStores();
  const storesWithSlug = stores.filter((s) => s.slug);

  if (storesWithSlug.length === 0) {
    const products = await searchProducts(query, maxResultsPerStore * 5);
    return { stores: [], products, note: "Could not resolve individual store slugs — showing generic results" };
  }

  const allResults: ProductResult[] = [];
  // Sequential — all store searches share a single browser page; do not parallelise.
  for (const store of storesWithSlug) {
    try {
      const products = await searchProductsInStore(query, store.slug!, maxResultsPerStore);
      allResults.push(...products);
    } catch {
      // Skip stores that error or don't carry the product
    }
  }

  // Sort by numeric price ascending; items with no parseable price go to the end
  allResults.sort((a, b) => {
    const priceA = parseFloat((a.price || '').replace('$', ''));
    const priceB = parseFloat((b.price || '').replace('$', ''));
    return (isNaN(priceA) ? Infinity : priceA) - (isNaN(priceB) ? Infinity : priceB);
  });

  return { stores: storesWithSlug, products: allResults };
}

// Ensure browser cleanup on process exit
process.on("exit", () => {
  if (context) {
    context.close().catch(() => {});
  }
});

process.on("SIGINT", async () => {
  await closeBrowser();
  process.exit(0);
});

process.on("SIGTERM", async () => {
  await closeBrowser();
  process.exit(0);
});
