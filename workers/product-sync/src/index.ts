/**
 * Hercules Product Sync Worker
 *
 * This Cloudflare Worker handles:
 * 1. Daily cron job to sync all products from WooCommerce
 * 2. Webhook endpoint to receive real-time product updates
 * 3. Image caching in KV storage (thumbnails)
 * 4. Product data storage in KV
 */

export interface Env {
  PRODUCTS_KV: KVNamespace;
  PRODUCTS_BUCKET?: R2Bucket;  // Optional - enable R2 in Cloudflare dashboard
  CLIENT_LOGOS_BUCKET?: R2Bucket;  // R2 bucket for client trust logos
  WC_STORE_URL: string;
  ASTRO_SITE_URL: string;
  WC_CONSUMER_KEY: string;
  WC_CONSUMER_SECRET: string;
  WEBHOOK_SECRET: string;
  GITHUB_TOKEN?: string;  // GitHub Personal Access Token for triggering workflow_dispatch
}

// GitHub repo for triggering auto-rebuild
const GITHUB_REPO = 'royboy31/hercules-live-de';
const GITHUB_WORKFLOW = 'deploy.yml';

// Worker base URL for image serving
const WORKER_URL = 'https://hercules-product-sync-live.gilles-86d.workers.dev';

interface WCProduct {
  id: number;
  name: string;
  slug: string;
  permalink: string;
  status: string;  // publish, draft, pending, private, trash
  type: string;
  featured: boolean;
  description: string;
  short_description: string;
  sku: string;
  price: string;
  regular_price: string;
  sale_price: string;
  on_sale: boolean;
  stock_status: string;
  menu_order: number;  // Product sort order in WordPress
  categories: Array<{ id: number; name: string; slug: string }>;
  tags: Array<{ id: number; name: string; slug: string }>;
  images: Array<{ id: number; src: string; alt: string }>;
  attributes: Array<{
    id: number;
    name: string;
    options: string[];
  }>;
  variations: number[];
  meta_data?: Array<{ key: string; value: any }>;
  // Custom fields exposed by our REST API filter
  addon_options?: Record<string, {
    options: Array<{
      name: string;
      image?: string;
      price_table?: Array<{ qty: number; price: number }>;
    }>;
    visible_if_option?: string | null;
  }>;
  allowed_addon_ids?: number[];
  estimated_delivery_date?: string;
  // Per-category positions exposed by our REST API filter (from _cat_pos_* meta)
  category_positions?: Record<string, number>;
  // ACF PDF fields for Design Box section (exposed by our REST API filter)
  pdf_url?: string | null;
  pdf_2_url?: string | null;
  // FAQ fields (exposed by our REST API filter)
  faq?: Array<{ question: string; answer: string }>;
  // Missive-only flag (exposed by hercules-missive-only plugin)
  missive_only?: boolean;
  // Primary category from Rank Math (exposed by hercules-primary-category-api.php)
  primary_category?: { id: number; name: string; slug: string } | null;
  date_modified?: string;
}

interface WCVariation {
  id: number;
  price: string;
  regular_price: string;
  sale_price: string;
  on_sale: boolean;
  attributes: Array<{ name: string; option: string }>;
  image?: { src: string; alt: string };
  meta_data?: Array<{ key: string; value: any }>;
  // Custom fields exposed by our REST API filter
  conditional_prices?: Array<{ qty: number; price: string | number }>;
  lead_time?: string;
}

interface SyncedProduct {
  id: number;
  name: string;
  slug: string;
  type: string;
  featured: boolean;
  description: string;
  short_description: string;
  sku: string;
  price: string;
  regular_price: string;
  sale_price: string;
  on_sale: boolean;
  currency: string;
  stock_status: string;
  categories: Array<{ id: number; name: string; slug: string }>;
  tags: Array<{ id: number; name: string; slug: string }>;
  images: Array<{
    id: number;
    src: string;
    local_src: string;
    thumbnail: string;
    local_thumbnail: string;
    alt: string;
  }>;
  attributes: Array<{
    id: number;
    name: string;
    slug: string;
    options: Array<{
      value: string;
      label: string;
      price_adjustment?: number;
    }>;
  }>;
  variations: Array<{
    id: number;
    attributes: Record<string, string>;
    price: string;
    regular_price: string;
    on_sale: boolean;
    conditional_prices?: Array<{ qty: number; price: number }>;
    lead_time?: string;
  }>;
  // Pearl plugin addon options
  addon_options?: Record<string, {
    options: Array<{
      name: string;
      image?: string;
      price_table?: Array<{ qty: number; price: number }>;
    }>;
    visible_if_option?: string | null;
  }>;
  allowed_addon_ids?: number[];
  estimated_delivery_date?: string;
  // Badge fields from custom meta
  made_in_europe: boolean;
  green_product: boolean;
  // USP (Unique Selling Points) for card display
  card_features: string[];
  // Product sort order (from WordPress menu_order)
  menu_order: number;
  // Per-category positions (from _cat_pos_{term_id} meta fields)
  // Key is category term_id, value is position within that category
  category_positions: Record<string, number>;
  // ACF PDF fields for Design Box section
  pdf_url: string | null;
  pdf_2_url: string | null;
  // FAQ items
  faq: Array<{ question: string; answer: string }>;
  // Missive-only flag (hidden from website, visible in Missive CRM)
  missive_only: boolean;
  // Primary category for breadcrumbs (from Rank Math via hercules-primary-category-api.php)
  primary_category: { id: number; name: string; slug: string } | null;
  // Number of images successfully cached in KV (for frontend to know how many thumbnails to show)
  cached_image_count: number;
  date_modified: string;
  synced_at: string;
}

// WooCommerce Category from API
interface WCCategory {
  id: number;
  name: string;
  slug: string;
  parent: number;
  description: string;
  display: string;
  image: { id: number; src: string; alt: string } | null;
  menu_order: number;
  count: number;
  // Custom meta exposed by our REST API filter
  second_description?: string;
  // FAQ items from category custom fields
  faq?: Array<{ question: string; answer: string }>;
  // SEO override fields
  seo_h1?: string;
  seo_title?: string;
}

// WordPress Post from REST API
interface WPPost {
  id: number;
  date: string;
  date_gmt: string;
  modified: string;
  modified_gmt: string;
  slug: string;
  status: string;
  type: string;
  link: string;
  title: { rendered: string };
  content: { rendered: string; protected: boolean };
  excerpt: { rendered: string; protected: boolean };
  author: number;
  featured_media: number;
  categories: number[];
  tags: number[];
  // Embedded data when using _embed
  _embedded?: {
    author?: Array<{ id: number; name: string; avatar_urls?: Record<string, string> }>;
    'wp:featuredmedia'?: Array<{ id: number; source_url: string; alt_text: string; media_details?: { sizes?: Record<string, { source_url: string }> } }>;
    'wp:term'?: Array<Array<{ id: number; name: string; slug: string }>>;
  };
}

// Synced Post format
interface SyncedPost {
  id: number;
  title: string;
  slug: string;
  date: string;
  modified: string;
  excerpt: string;
  content: string;
  author: {
    id: number;
    name: string;
    avatar: string | null;
  };
  featuredImage: string | null;
  localFeaturedImage: string | null;
  categories: Array<{ id: number; name: string; slug: string }>;
  tags: Array<{ id: number; name: string; slug: string }>;
  synced_at: string;
}

// Synced Category format
interface SyncedCategory {
  id: number;
  name: string;
  slug: string;
  parent: number;
  description: string;
  second_description: string | null;
  // FAQ items from category custom fields
  faq: Array<{ question: string; answer: string }>;
  // SEO override fields
  seo_h1: string | null;
  seo_title: string | null;
  image: string | null;
  localImage: string | null;
  productCount: number;
  menuOrder: number;
  synced_at: string;
}

// WooCommerce REST API client
class WooCommerceClient {
  private baseUrl: string;
  private consumerKey: string;
  private consumerSecret: string;

  constructor(baseUrl: string, consumerKey: string, consumerSecret: string) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.consumerKey = consumerKey;
    this.consumerSecret = consumerSecret;
  }

  private getAuthHeader(): string {
    const credentials = btoa(`${this.consumerKey}:${this.consumerSecret}`);
    return `Basic ${credentials}`;
  }

  async fetchProducts(page: number = 1, perPage: number = 100, modifiedAfter?: string): Promise<WCProduct[]> {
    // Only fetch published products (exclude drafts, private, pending, trash)
    let url = `${this.baseUrl}/wp-json/wc/v3/products?page=${page}&per_page=${perPage}&status=publish`;
    if (modifiedAfter) {
      url += `&modified_after=${encodeURIComponent(modifiedAfter)}`;
    }

    const response = await fetch(url, {
      headers: {
        'Authorization': this.getAuthHeader(),
        'Content-Type': 'application/json',
      },
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch products: ${response.status} ${response.statusText}`);
    }

    return response.json();
  }

  async fetchAllProducts(modifiedAfter?: string): Promise<WCProduct[]> {
    const allProducts: WCProduct[] = [];
    let page = 1;
    let hasMore = true;

    while (hasMore) {
      const products = await this.fetchProducts(page, 100, modifiedAfter);
      allProducts.push(...products);

      if (products.length < 100) {
        hasMore = false;
      } else {
        page++;
      }
    }

    return allProducts;
  }

  async fetchProductVariations(productId: number): Promise<WCVariation[]> {
    const url = `${this.baseUrl}/wp-json/wc/v3/products/${productId}/variations?per_page=100`;

    const response = await fetch(url, {
      headers: {
        'Authorization': this.getAuthHeader(),
        'Content-Type': 'application/json',
      },
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch variations for product ${productId}: ${response.status}`);
    }

    return response.json();
  }

  async fetchProduct(productId: number): Promise<WCProduct> {
    const url = `${this.baseUrl}/wp-json/wc/v3/products/${productId}`;

    const response = await fetch(url, {
      headers: {
        'Authorization': this.getAuthHeader(),
        'Content-Type': 'application/json',
      },
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch product ${productId}: ${response.status}`);
    }

    return response.json();
  }

  async fetchCategories(): Promise<WCCategory[]> {
    // Use Hercules API endpoint which includes second_description
    const url = `${this.baseUrl}/wp-json/hercules/v1/categories`;

    const response = await fetch(url, {
      headers: {
        'Content-Type': 'application/json',
      },
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch categories: ${response.status}`);
    }

    // Map Hercules API response to WCCategory format
    const herculesCategories = await response.json();
    return herculesCategories.map((cat: any) => ({
      id: cat.id,
      name: cat.name,
      slug: cat.slug,
      parent: cat.parent,
      description: cat.description,
      display: 'default',
      image: null,
      menu_order: 0,
      count: cat.count,
      second_description: cat.second_description,
      // FAQ items from category custom fields
      faq: cat.faq || [],
      // SEO override fields
      seo_h1: cat.seo_h1,
      seo_title: cat.seo_title,
    }));
  }

  async fetchCategory(categoryId: number): Promise<WCCategory> {
    const url = `${this.baseUrl}/wp-json/wc/v3/products/categories/${categoryId}`;

    const response = await fetch(url, {
      headers: {
        'Authorization': this.getAuthHeader(),
        'Content-Type': 'application/json',
      },
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch category ${categoryId}: ${response.status}`);
    }

    const wcCategory: WCCategory = await response.json();

    // Enrich with custom fields from Hercules API (seo_h1, seo_title, second_description, faq)
    try {
      const herculesRes = await fetch(`${this.baseUrl}/wp-json/hercules/v1/category/${wcCategory.slug}`);
      if (herculesRes.ok) {
        const herculesData: any = await herculesRes.json();
        wcCategory.seo_h1 = herculesData.seo_h1 || undefined;
        wcCategory.seo_title = herculesData.seo_title || undefined;
        wcCategory.second_description = herculesData.second_description || undefined;
        wcCategory.faq = herculesData.faq || [];
      }
    } catch (e) {
      console.error(`Failed to enrich category ${categoryId} from Hercules API: ${e}`);
    }

    return wcCategory;
  }

  // WordPress Posts API (standard WP REST API, no auth required for public posts)
  async fetchPosts(page: number = 1, perPage: number = 100): Promise<WPPost[]> {
    // Use _embed to get author, featured image, and terms in one request
    const url = `${this.baseUrl}/wp-json/wp/v2/posts?page=${page}&per_page=${perPage}&status=publish&_embed`;

    const response = await fetch(url, {
      headers: {
        'Content-Type': 'application/json',
      },
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch posts: ${response.status} ${response.statusText}`);
    }

    return response.json();
  }

  async fetchAllPosts(): Promise<WPPost[]> {
    const allPosts: WPPost[] = [];
    let page = 1;
    let hasMore = true;

    while (hasMore) {
      const posts = await this.fetchPosts(page, 100);
      allPosts.push(...posts);

      if (posts.length < 100) {
        hasMore = false;
      } else {
        page++;
      }
    }

    return allPosts;
  }

  // Returns null when the post is no longer publicly visible, so the caller can
  // evict it from KV. WordPress answers 401/403 for a scheduled, draft or private
  // post and 404 once it is gone — it never reveals the status in those cases, so
  // throwing here would leave the post cached forever. Any other failure (5xx,
  // network) still throws, so a transient WordPress outage cannot empty the cache.
  async fetchPost(postId: number): Promise<WPPost | null> {
    const url = `${this.baseUrl}/wp-json/wp/v2/posts/${postId}?_embed`;

    const response = await fetch(url, {
      headers: {
        'Content-Type': 'application/json',
      },
    });

    if (response.status === 401 || response.status === 403 || response.status === 404) {
      return null;
    }

    if (!response.ok) {
      throw new Error(`Failed to fetch post ${postId}: ${response.status}`);
    }

    return response.json();
  }
}

// Image sync helper - caches images in KV storage
// Supports both full size (600x600) and thumbnail (300x300) versions
// Optional imageIndex parameter for caching gallery images (0 = main, 1+ = gallery)
// Skips download if image already exists in KV (saves API calls when hitting daily limits)
async function syncImageToKV(
  kv: KVNamespace,
  imageUrl: string,
  productSlug: string,
  imageIndex: number = 0,
  forceRefresh: boolean = false,
  size: 'full' | 'thumb' = 'full',
  attachmentId?: number
): Promise<boolean> {
  if (!imageUrl || !productSlug) {
    return false;
  }

  // Key format: image:{slug} for main (index 0), image:{slug}:{index} for gallery
  // Add :thumb suffix for thumbnail versions
  let kvKey = imageIndex === 0 ? `image:${productSlug}` : `image:${productSlug}:${imageIndex}`;
  if (size === 'thumb') {
    kvKey += ':thumb';
  }

  try {
    // Check if image already exists in KV (skip download to save API calls).
    // When the caller knows the WP attachment id, a cached entry only counts as
    // current if its stored attachmentId matches - a replaced image (new id,
    // same slug/index) falls through and gets re-downloaded.
    if (!forceRefresh) {
      const { value: existing, metadata: existingMeta } = await kv.getWithMetadata<{
        attachmentId?: number;
      }>(kvKey);
      if (existing && (attachmentId === undefined || existingMeta?.attachmentId === attachmentId)) {
        // Image already cached and still current, skip
        return true;
      }
    }

    // Try to fetch WebP version first (pre-converted on WordPress server)
    // WordPress stores WebP alongside originals with .webp APPENDED (e.g., image.png.webp)
    const webpUrl = /\.(png|jpe?g)$/i.test(imageUrl) ? imageUrl + '.webp' : imageUrl;
    let response: Response;
    let contentType: string;

    // Try WebP first
    if (webpUrl !== imageUrl) {
      response = await fetch(webpUrl, {
        headers: {
          'User-Agent': 'Hercules-Product-Sync/1.0',
        },
      });

      if (response.ok) {
        contentType = 'image/webp';
        console.log(`Using WebP: ${webpUrl}`);
      } else {
        // Fall back to original format
        response = await fetch(imageUrl, {
          headers: {
            'User-Agent': 'Hercules-Product-Sync/1.0',
          },
        });
        contentType = response.headers.get('content-type') || 'image/png';
      }
    } else {
      // No WebP conversion possible (URL doesn't end in png/jpg)
      response = await fetch(imageUrl, {
        headers: {
          'User-Agent': 'Hercules-Product-Sync/1.0',
        },
      });
      contentType = response.headers.get('content-type') || 'image/png';
    }

    if (!response.ok) {
      console.error(`Failed to fetch image: ${imageUrl} - ${response.status} (tried WebP: ${webpUrl})`);
      return false;
    }

    const imageBuffer = await response.arrayBuffer();
    console.log(`Successfully fetched: ${response.url} (${contentType}, ${imageBuffer.byteLength} bytes)`);

    // For thumbnails, reject if the image is too large (> 30KB)
    // This prevents caching full-size images as "thumbnails" when WordPress
    // didn't generate proper thumbnail sizes
    const MAX_THUMB_SIZE = 30 * 1024; // 30KB - proper 150x150 thumbs are typically 5-15KB
    if (size === 'thumb' && imageBuffer.byteLength > MAX_THUMB_SIZE) {
      console.warn(`Rejecting oversized thumbnail (${imageBuffer.byteLength} bytes > ${MAX_THUMB_SIZE}): ${imageUrl}`);
      return false;
    }

    // Store image as base64 in KV with metadata
    // Use chunked conversion to avoid call stack overflow for large images
    const bytes = new Uint8Array(imageBuffer);
    const chunkSize = 0x8000; // 32KB chunks
    let binaryString = '';
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const chunk = bytes.subarray(i, i + chunkSize);
      binaryString += String.fromCharCode.apply(null, Array.from(chunk));
    }
    const base64Image = btoa(binaryString);

    await kv.put(
      kvKey,
      base64Image,
      {
        metadata: {
          contentType,
          originalUrl: imageUrl,
          syncedAt: new Date().toISOString(),
          imageIndex,
          size,
          attachmentId,
        },
      }
    );

    console.log(`Cached image ${imageIndex} (${size}) for ${productSlug}`);
    return true;
  } catch (error) {
    console.error(`Error syncing image ${imageIndex} (${size}) for ${productSlug}:`, error);
    return false;
  }
}

// Helper: encode ArrayBuffer as base64 and store in KV with metadata
async function cacheImageInKV(
  kv: KVNamespace,
  imageBuffer: ArrayBuffer,
  contentType: string,
  originalUrl: string,
  kvKey: string,
  imageIndex: number,
  size: string,
  attachmentId?: number
): Promise<void> {
  try {
    const bytes = new Uint8Array(imageBuffer);
    const chunkSize = 0x8000;
    let binaryString = '';
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const chunk = bytes.subarray(i, i + chunkSize);
      binaryString += String.fromCharCode.apply(null, Array.from(chunk));
    }
    await kv.put(kvKey, btoa(binaryString), {
      metadata: { contentType, originalUrl, syncedAt: new Date().toISOString(), imageIndex, size, attachmentId },
    });
  } catch (e) {
    console.error('Failed to async cache image in KV:', e);
  }
}

// Image sync helper (optional - only used if R2 bucket is available)
async function syncImageToR2(
  bucket: R2Bucket | undefined,
  imageUrl: string,
  productSlug: string,
  imageIndex: number,
  isThumbnail: boolean = false
): Promise<string> {
  // If no bucket available, return original URL
  if (!bucket) {
    return imageUrl;
  }

  try {
    // Fetch the image
    const response = await fetch(imageUrl);
    if (!response.ok) {
      throw new Error(`Failed to fetch image: ${imageUrl}`);
    }

    const imageBuffer = await response.arrayBuffer();
    const contentType = response.headers.get('content-type') || 'image/png';

    // Generate a filename
    const extension = imageUrl.split('.').pop()?.split('?')[0] || 'png';
    const suffix = isThumbnail ? '-thumb' : '';
    const filename = `products/${productSlug}/${imageIndex}${suffix}.${extension}`;

    // Upload to R2
    await bucket.put(filename, imageBuffer, {
      httpMetadata: {
        contentType,
      },
    });

    return filename;
  } catch (error) {
    console.error(`Error syncing image ${imageUrl}:`, error);
    return imageUrl; // Return original URL on error
  }
}

// Transform WC product to synced format
async function transformProduct(
  product: WCProduct,
  variations: WCVariation[],
  bucket: R2Bucket | undefined,
  syncImages: boolean = true
): Promise<SyncedProduct> {
  // Sync images if enabled
  const images = await Promise.all(
    product.images.map(async (img, index) => {
      let localSrc = img.src;
      let localThumbnail = img.src.replace(/(\.[^.]+)$/, '-361x361$1');

      if (syncImages) {
        localSrc = await syncImageToR2(bucket, img.src, product.slug, index, false);
        localThumbnail = await syncImageToR2(bucket, localThumbnail, product.slug, index, true);
      }

      return {
        id: img.id,
        src: img.src,
        local_src: localSrc,
        thumbnail: img.src.replace(/(\.[^.]+)$/, '-361x361$1'),
        local_thumbnail: localThumbnail,
        alt: img.alt,
      };
    })
  );

  // Transform variations with conditional pricing
  const transformedVariations = variations.map(v => {
    // Parse conditional prices - convert string prices to numbers
    const conditionalPrices = v.conditional_prices?.map(cp => ({
      qty: Number(cp.qty),
      price: typeof cp.price === 'string' ? parseFloat(cp.price.replace(',', '.')) : cp.price,
    }));

    return {
      id: v.id,
      attributes: Object.fromEntries(
        v.attributes.map(attr => [attr.name.toLowerCase().replace(/\s+/g, '_'), attr.option])
      ),
      price: v.price,
      regular_price: v.regular_price,
      on_sale: v.on_sale,
      conditional_prices: conditionalPrices,
      lead_time: v.lead_time,
    };
  });

  // Transform attributes
  const transformedAttributes = product.attributes.map(attr => ({
    id: attr.id,
    name: attr.name,
    slug: `pa_${attr.name.toLowerCase().replace(/\s+/g, '-')}`,
    options: attr.options.map(opt => ({
      value: opt.toLowerCase().replace(/\s+/g, '-').replace(/[()]/g, ''),
      label: opt,
    })),
  }));

  // Extract badge fields from meta_data
  const metaData = product.meta_data || [];
  const getMeta = (key: string): any => {
    const meta = metaData.find((m: any) => m.key === key);
    return meta?.value;
  };

  // Badge fields: "1" or 1 = true, "0" or 0 or undefined = false
  const madeInEurope = getMeta('made_in_europe');
  const greenProduct = getMeta('green_product');

  // USP (Unique Selling Points) for card display - up to 4 items
  const cardFeatures: string[] = [];
  for (let i = 1; i <= 4; i++) {
    const usp = getMeta(`usp_${i}`);
    if (usp && typeof usp === 'string' && usp.trim()) {
      cardFeatures.push(usp.trim());
    }
  }

  // Per-category positions (from _cat_pos_{term_id} meta fields)
  // These are now exposed as a top-level field by our REST API filter
  const categoryPositions: Record<string, number> = product.category_positions || {};

  return {
    id: product.id,
    name: product.name,
    slug: product.slug,
    type: product.type,
    featured: product.featured,
    description: product.description,
    short_description: product.short_description,
    sku: product.sku,
    price: product.price,
    regular_price: product.regular_price,
    sale_price: product.sale_price,
    on_sale: product.on_sale,
    currency: 'EUR',
    stock_status: product.stock_status,
    categories: product.categories,
    tags: product.tags,
    images,
    attributes: transformedAttributes,
    variations: transformedVariations,
    // Pearl plugin addon options from REST API
    addon_options: product.addon_options,
    allowed_addon_ids: product.allowed_addon_ids,
    estimated_delivery_date: product.estimated_delivery_date,
    // Badge fields from custom meta
    made_in_europe: madeInEurope === '1' || madeInEurope === 1 || madeInEurope === true,
    green_product: greenProduct === '1' || greenProduct === 1 || greenProduct === true,
    // USP features for card display
    card_features: cardFeatures,
    // Product sort order (from WordPress menu_order)
    menu_order: product.menu_order || 0,
    // Per-category positions
    category_positions: categoryPositions,
    // ACF PDF fields for Design Box section
    pdf_url: product.pdf_url || null,
    pdf_2_url: product.pdf_2_url || null,
    // FAQ items from ACF fields
    faq: product.faq || [],
    // Missive-only flag (hidden from website, visible in Missive CRM)
    missive_only: product.missive_only || getMeta('_missive_only') === 'yes',
    // Primary category for breadcrumbs (from Rank Math meta)
    primary_category: (() => {
      const primaryCatId = getMeta('rank_math_primary_product_cat');
      if (primaryCatId && primaryCatId !== '0') {
        const catId = parseInt(primaryCatId, 10);
        const matchedCat = product.categories.find((c: any) => c.id === catId);
        if (matchedCat) {
          return { id: matchedCat.id, name: matchedCat.name, slug: matchedCat.slug };
        }
      }
      return product.primary_category || null;
    })(),
    // Will be updated after image caching
    cached_image_count: 0,
    date_modified: product.date_modified || new Date().toISOString(),
    synced_at: new Date().toISOString(),
  };
}

// Batch size for product sync (to stay under subrequest limit)
// With 2 sizes per image (full + thumb) and fallback logic, subrequests add up fast
const BATCH_SIZE = 1;

// Max gallery images to cache per product (to stay within 50 subrequest limit)
// Now caching 2 sizes per image (full 600x600 + thumb 300x300)
// 1 product × 5 images × 2 sizes × 2 fetches (WebP + fallback) = 20 subrequests max
const MAX_GALLERY_IMAGES = 5;

// Main sync function with batching support
// forceImageRefresh: if true, re-download all images even if already cached (for upgrading image sizes)
// prefetchedProducts: if provided, skip fetching and use these products (avoids re-fetching on every batch)
// modifiedAfter: if set, only fetch products modified after this ISO timestamp (delta sync)
async function syncAllProducts(env: Env, offset: number = 0, forceImageRefresh: boolean = false, forceIndex: boolean = false, prefetchedProducts?: WCProduct[], modifiedAfter?: string): Promise<{ synced: number; errors: string[]; hasMore: boolean; nextOffset: number }> {
  const client = new WooCommerceClient(
    env.WC_STORE_URL,
    env.WC_CONSUMER_KEY,
    env.WC_CONSUMER_SECRET
  );

  const errors: string[] = [];
  let synced = 0;

  try {
    // Use pre-fetched products if available, otherwise fetch
    let allProducts: WCProduct[];
    if (prefetchedProducts) {
      allProducts = prefetchedProducts;
      console.log(`Using pre-fetched ${allProducts.length} products, syncing from offset ${offset}`);
    } else {
      console.log(modifiedAfter ? `Fetching products modified after ${modifiedAfter}...` : 'Fetching all products...');
      allProducts = await client.fetchAllProducts(modifiedAfter);
      console.log(`Found ${allProducts.length} products${modifiedAfter ? ' (modified)' : ''}, syncing from offset ${offset}`);
    }

    // Fetch categories only on first batch
    if (offset === 0) {
      console.log('Fetching categories...');
      const categories = await client.fetchCategories();
      await env.PRODUCTS_KV.put('categories', JSON.stringify(categories));
    }

    // Get batch of products
    const products = allProducts.slice(offset, offset + BATCH_SIZE);
    const hasMore = offset + BATCH_SIZE < allProducts.length;
    const nextOffset = offset + BATCH_SIZE;

    // Process each product in batch
    for (const product of products) {
      try {
        console.log(`Syncing product ${product.id}: ${product.name}`);

        // Fetch variations for variable products
        let variations: WCVariation[] = [];
        if (product.type === 'variable' && product.variations?.length > 0) {
          variations = await client.fetchProductVariations(product.id);
        }

        // Transform and sync (skip image sync since R2 not enabled)
        const syncedProduct = await transformProduct(
          product,
          variations,
          env.PRODUCTS_BUCKET,
          false // Don't sync images - no R2 bucket
        );

        // Cache gallery images in KV (limited to MAX_GALLERY_IMAGES to stay within subrequest limits)
        // forceRefresh parameter passed from sync endpoint to re-download all images
        // Cache both main and thumb versions using WordPress custom sizes:
        // - Main: 361x361 for exact 361px display on category cards (~10-15KB WebP)
        // - Thumb: 100x100 for 83px display in thumbnail carousels (~2-5KB WebP)
        let cachedImageCount = 0;
        if (product.slug && product.images?.length > 0) {
          const imagesToCache = Math.min(product.images.length, MAX_GALLERY_IMAGES);
          for (let i = 0; i < imagesToCache; i++) {
            const img = product.images[i];
            if (img?.src) {
              // Cache main size (361x361) for category cards - exact match for display size
              const mainUrl = img.src.replace(/(\.[^.]+)$/, '-361x361$1');
              let mainSuccess = await syncImageToKV(env.PRODUCTS_KV, mainUrl, product.slug, i, forceImageRefresh, 'full', img.id);
              if (!mainSuccess && img.src !== mainUrl) {
                // Fallback to 300x300, then 600x600, then original
                const fallback300 = img.src.replace(/(\.[^.]+)$/, '-300x300$1');
                mainSuccess = await syncImageToKV(env.PRODUCTS_KV, fallback300, product.slug, i, true, 'full', img.id);
                if (!mainSuccess) {
                  const fallback600 = img.src.replace(/(\.[^.]+)$/, '-600x600$1');
                  mainSuccess = await syncImageToKV(env.PRODUCTS_KV, fallback600, product.slug, i, true, 'full', img.id);
                }
              }

              // Cache thumbnail (100x100) for thumbnail carousels - ~2-5KB WebP
              const thumbUrl = img.src.replace(/(\.[^.]+)$/, '-100x100$1');
              let thumbSuccess = await syncImageToKV(env.PRODUCTS_KV, thumbUrl, product.slug, i, forceImageRefresh, 'thumb', img.id);
              if (!thumbSuccess && img.src !== thumbUrl) {
                // Fallback to 83x83 (exact display size) if 100x100 doesn't exist
                const fallback83 = img.src.replace(/(\.[^.]+)$/, '-83x83$1');
                thumbSuccess = await syncImageToKV(env.PRODUCTS_KV, fallback83, product.slug, i, true, 'thumb', img.id);
              }

              if (mainSuccess || thumbSuccess) {
                cachedImageCount++;
              }
            }
          }
        }

        // Update product with cached image count and re-save
        syncedProduct.cached_image_count = cachedImageCount;
        await env.PRODUCTS_KV.put(
          `product:${product.id}`,
          JSON.stringify(syncedProduct)
        );
        await env.PRODUCTS_KV.put(
          `product:slug:${product.slug}`,
          JSON.stringify(syncedProduct)
        );

        synced++;
      } catch (error) {
        const errorMsg = `Error syncing product ${product.id}: ${error}`;
        console.error(errorMsg);
        errors.push(errorMsg);
      }
    }

    // Update product index on first batch
    if (offset === 0) {
      const toIndexEntry = (p: WCProduct) => ({
        id: p.id,
        name: p.name,
        slug: p.slug,
        featured: p.featured,
        categories: p.categories.map(c => c.slug),
        menu_order: p.menu_order || 0,
        missive_only: p.missive_only || p.meta_data?.find((m: any) => m.key === '_missive_only')?.value === 'yes',
        date_modified: p.date_modified || new Date().toISOString(),
        // First image's attachment id, used by the Astro build to version /image URLs
        image_v: p.images?.[0]?.id,
      });

      if (modifiedAfter) {
        // Delta sync: merge modified products into existing index
        if (allProducts.length === 0) {
          console.log('Delta sync: 0 modified products — index unchanged');
        } else {
          const existingRaw = await env.PRODUCTS_KV.get('product:index');
          const existingIndex: any[] = existingRaw ? JSON.parse(existingRaw) : [];
          const modifiedIds = new Set(allProducts.map(p => p.id));
          // Remove old entries for modified products, then append updated entries
          const filtered = existingIndex.filter((e: any) => !modifiedIds.has(e.id));
          const updatedEntries = allProducts.map(toIndexEntry);
          await env.PRODUCTS_KV.put('product:index', JSON.stringify([...filtered, ...updatedEntries]));
          console.log(`Delta index merge: ${updatedEntries.length} updated/added, ${filtered.length + updatedEntries.length} total`);
        }
      } else {
        // Full sync: replace entire index
        if (allProducts.length === 0) {
          console.error('Full sync: WooCommerce returned 0 products — skipping index write');
        } else {
          const productIndex = allProducts.map(toIndexEntry);
          await env.PRODUCTS_KV.put('product:index', JSON.stringify(productIndex));
        }
      }
    }

    // Store sync timestamp only when complete
    if (!hasMore) {
      await env.PRODUCTS_KV.put('last_sync', new Date().toISOString());
    }

    console.log(`Batch complete. Synced ${synced} products, ${errors.length} errors. HasMore: ${hasMore}`);
    return { synced, errors, hasMore, nextOffset };
  } catch (error) {
    const errorMsg = `Fatal sync error: ${error}`;
    console.error(errorMsg);
    errors.push(errorMsg);
    return { synced, errors, hasMore: false, nextOffset: 0 };
  }
}

// Delete a product from KV storage
async function deleteProduct(env: Env, productId: number): Promise<void> {
  // Get product to find slug for image deletion
  const productStr = await env.PRODUCTS_KV.get(`product:${productId}`);
  if (productStr) {
    const product = JSON.parse(productStr);
    // Delete by slug
    await env.PRODUCTS_KV.delete(`product:slug:${product.slug}`);
    // Delete cached image
    await env.PRODUCTS_KV.delete(`image:${product.slug}`);
    // Invalidate product-config cache
    await env.PRODUCTS_KV.delete(`product-config:${product.id}`);
    await env.PRODUCTS_KV.delete(`product-config:${product.slug}`);
  }

  // Delete by ID
  await env.PRODUCTS_KV.delete(`product:${productId}`);

  // Update index (remove product)
  const indexStr = await env.PRODUCTS_KV.get('product:index');
  if (indexStr) {
    const index = JSON.parse(indexStr);
    const filtered = index.filter((p: any) => p.id !== productId);
    await env.PRODUCTS_KV.put('product:index', JSON.stringify(filtered));
  }

  console.log(`Deleted product ${productId} from KV`);
}

// Sync a single product (for webhook updates)
async function syncSingleProduct(
  env: Env,
  productId: number,
  onIndexUpdated?: () => Promise<void>
): Promise<SyncedProduct | null> {
  const client = new WooCommerceClient(
    env.WC_STORE_URL,
    env.WC_CONSUMER_KEY,
    env.WC_CONSUMER_SECRET
  );

  const product = await client.fetchProduct(productId);

  // If product is not published (draft, pending, private, trash), remove from KV
  if (product.status !== 'publish') {
    console.log(`Product ${productId} is not published (status: ${product.status}), removing from KV`);
    await deleteProduct(env, productId);
    return null;
  }

  let variations: WCVariation[] = [];
  if (product.type === 'variable') {
    variations = await client.fetchProductVariations(productId);
  }

  const syncedProduct = await transformProduct(
    product,
    variations,
    env.PRODUCTS_BUCKET,
    false // Don't sync images - no R2 bucket
  );

  // Read old product data BEFORE writing, to detect image changes
  const oldProductStr = await env.PRODUCTS_KV.get(`product:slug:${product.slug}`);
  const oldProduct = oldProductStr ? JSON.parse(oldProductStr) : null;

  // The slug this product had at its last sync, to clean up after a permalink change
  const previousByIdStr = await env.PRODUCTS_KV.get(`product:${product.id}`);
  const previousSlug: string | null = previousByIdStr ? JSON.parse(previousByIdStr).slug ?? null : null;

  // Store product data in KV FIRST (before image sync)
  await env.PRODUCTS_KV.put(`product:${product.id}`, JSON.stringify(syncedProduct));
  await env.PRODUCTS_KV.put(`product:slug:${product.slug}`, JSON.stringify(syncedProduct));

  // Invalidate product-config cache so next configurator load re-fetches from WordPress
  await Promise.all([
    env.PRODUCTS_KV.delete(`product-config:${product.id}`),
    env.PRODUCTS_KV.delete(`product-config:${product.slug}`),
  ]);

  // Permalink changed: drop the old slug's record and cached images so the old URL
  // stops serving stale data (the build lists products from the index below).
  if (previousSlug && previousSlug !== product.slug) {
    const oldSlugKeys: string[] = [
      `product:slug:${previousSlug}`,
      `product-config:${previousSlug}`,
      `image:${previousSlug}`,
      `image:${previousSlug}:thumb`,
    ];
    for (let i = 1; i <= MAX_GALLERY_IMAGES; i++) {
      oldSlugKeys.push(`image:${previousSlug}:${i}`);
      oldSlugKeys.push(`image:${previousSlug}:${i}:thumb`);
    }
    await Promise.all(oldSlugKeys.map(key => env.PRODUCTS_KV.delete(key)));
    console.log(`Slug changed for product ${product.id}: ${previousSlug} -> ${product.slug}, cleared old slug keys`);
  }

  // Update the index BEFORE the image loop. The image loop can exhaust the Worker's
  // per-invocation limits on products with many images, which used to kill the run
  // before the index was written - leaving renamed products listed under their old slug
  // (their new URL 404ed and the old one showed stale data).
  await updateProductIndex(env, product, syncedProduct);
  if (onIndexUpdated) {
    try {
      await onIndexUpdated();
    } catch (error) {
      console.error(`onIndexUpdated failed for product ${productId}:`, error);
    }
  }

  // If images were reordered or replaced, delete ALL stale image KV entries first
  const oldImageIds: number[] = (oldProduct?.images || []).map((img: any) => img.id);
  const newImageIds: number[] = (product.images || []).map((img: any) => img.id);
  const imagesChanged =
    oldImageIds.length !== newImageIds.length ||
    newImageIds.some((id: number, i: number) => oldImageIds[i] !== id);

  if (imagesChanged && oldProduct) {
    const staleKeys: string[] = [`image:${product.slug}`, `image:${product.slug}:thumb`];
    const maxOld = Math.min(oldImageIds.length, MAX_GALLERY_IMAGES);
    for (let i = 1; i <= maxOld; i++) {
      staleKeys.push(`image:${product.slug}:${i}`);
      staleKeys.push(`image:${product.slug}:${i}:thumb`);
    }
    await Promise.all(staleKeys.map(key => env.PRODUCTS_KV.delete(key)));
    console.log(`Image list changed for ${product.slug}: cleared ${staleKeys.length} stale KV entries`);
  }

  // Force refresh images on webhook updates to ensure image changes are captured
  const forceImageRefresh = imagesChanged;

  // Cache gallery images in KV
  let cachedImageCount = 0;
  if (product.slug && product.images?.length > 0) {
    const imagesToCache = Math.min(product.images.length, MAX_GALLERY_IMAGES);
    for (let i = 0; i < imagesToCache; i++) {
      const img = product.images[i];
      if (img?.src) {
        // Cache main size (361x361) for category cards
        const mainUrl = img.src.replace(/(\.[^.]+)$/, '-361x361$1');
        let mainSuccess = await syncImageToKV(env.PRODUCTS_KV, mainUrl, product.slug, i, forceImageRefresh, 'full', img.id);
        if (!mainSuccess && img.src !== mainUrl) {
          const fallback300 = img.src.replace(/(\.[^.]+)$/, '-300x300$1');
          mainSuccess = await syncImageToKV(env.PRODUCTS_KV, fallback300, product.slug, i, forceImageRefresh, 'full', img.id);
          if (!mainSuccess) {
            const fallback600 = img.src.replace(/(\.[^.]+)$/, '-600x600$1');
            mainSuccess = await syncImageToKV(env.PRODUCTS_KV, fallback600, product.slug, i, forceImageRefresh, 'full', img.id);
          }
        }

        // Cache thumbnail (100x100)
        const thumbUrl = img.src.replace(/(\.[^.]+)$/, '-100x100$1');
        let thumbSuccess = await syncImageToKV(env.PRODUCTS_KV, thumbUrl, product.slug, i, forceImageRefresh, 'thumb', img.id);
        if (!thumbSuccess && img.src !== thumbUrl) {
          const fallback83 = img.src.replace(/(\.[^.]+)$/, '-83x83$1');
          thumbSuccess = await syncImageToKV(env.PRODUCTS_KV, fallback83, product.slug, i, forceImageRefresh, 'thumb', img.id);
        }

        if (mainSuccess || thumbSuccess) {
          cachedImageCount++;
        }
      }
    }
  }

  // Update cached_image_count and re-save if any images were cached
  if (cachedImageCount !== syncedProduct.cached_image_count) {
    syncedProduct.cached_image_count = cachedImageCount;
    await env.PRODUCTS_KV.put(`product:${product.id}`, JSON.stringify(syncedProduct));
    await env.PRODUCTS_KV.put(`product:slug:${product.slug}`, JSON.stringify(syncedProduct));
  }

  console.log(`Synced product ${productId} with ${cachedImageCount} cached images`);

  return syncedProduct;
}

// Insert or replace one product's entry in `product:index` (what the Astro build lists).
async function updateProductIndex(env: Env, product: WCProduct, syncedProduct: SyncedProduct): Promise<void> {
  const indexStr = await env.PRODUCTS_KV.get('product:index');
  if (indexStr) {
    const index = JSON.parse(indexStr);
    const existingIndex = index.findIndex((p: any) => p.id === product.id);
    const getMeta = (key: string) => product.meta_data?.find(m => m.key === key)?.value;
    const newEntry = {
      id: product.id,
      name: product.name,
      slug: product.slug,
      featured: product.featured,
      categories: product.categories.map(c => c.slug),
      menu_order: product.menu_order || 0,
      date_modified: product.date_modified || new Date().toISOString(),
      missive_only: product.missive_only || getMeta('_missive_only') === 'yes',
      // First image's attachment id, used by the Astro build to version /image URLs
      image_v: product.images?.[0]?.id,
    };

    if (existingIndex >= 0) {
      index[existingIndex] = newEntry;
    } else {
      index.push(newEntry);
    }

    await env.PRODUCTS_KV.put('product:index', JSON.stringify(index));
  }
}

// Transform WC category to synced format
function transformCategory(category: WCCategory): SyncedCategory {
  return {
    id: category.id,
    name: category.name,
    slug: category.slug,
    parent: category.parent,
    description: category.description,
    second_description: category.second_description || null,
    // FAQ items from category custom fields
    faq: category.faq || [],
    // SEO override fields
    seo_h1: category.seo_h1 || null,
    seo_title: category.seo_title || null,
    image: category.image?.src || null,
    localImage: category.slug ? `${WORKER_URL}/category-image/${category.slug}` : null,
    productCount: category.count,
    menuOrder: category.menu_order,
    synced_at: new Date().toISOString(),
  };
}

// Sync all categories
async function syncAllCategories(env: Env): Promise<{ synced: number; errors: string[] }> {
  const client = new WooCommerceClient(
    env.WC_STORE_URL,
    env.WC_CONSUMER_KEY,
    env.WC_CONSUMER_SECRET
  );

  const errors: string[] = [];
  let synced = 0;

  try {
    console.log('Fetching all categories...');
    const categories = await client.fetchCategories();
    console.log(`Found ${categories.length} categories`);

    // Build category index
    const categoryIndex: Array<{ id: number; name: string; slug: string; parent: number; productCount: number }> = [];

    for (const category of categories) {
      try {
        console.log(`Syncing category ${category.id}: ${category.name}`);

        const syncedCategory = transformCategory(category);

        // Store in KV by ID
        await env.PRODUCTS_KV.put(
          `category:${category.id}`,
          JSON.stringify(syncedCategory)
        );

        // Store by slug for easy lookup
        await env.PRODUCTS_KV.put(
          `category:slug:${category.slug}`,
          JSON.stringify(syncedCategory)
        );

        // Cache category image if it exists
        if (category.image?.src && category.slug) {
          await syncImageToKV(env.PRODUCTS_KV, category.image.src, `category:${category.slug}`);
        }

        // Add to index
        categoryIndex.push({
          id: category.id,
          name: category.name,
          slug: category.slug,
          parent: category.parent,
          productCount: category.count,
        });

        synced++;
      } catch (error) {
        const errorMsg = `Error syncing category ${category.id}: ${error}`;
        console.error(errorMsg);
        errors.push(errorMsg);
      }
    }

    // Store category index
    await env.PRODUCTS_KV.put('category:index', JSON.stringify(categoryIndex));

    // Also store the old format for backward compatibility
    await env.PRODUCTS_KV.put('categories', JSON.stringify(categories));

    console.log(`Category sync complete. Synced ${synced} categories, ${errors.length} errors`);
    return { synced, errors };
  } catch (error) {
    const errorMsg = `Fatal category sync error: ${error}`;
    console.error(errorMsg);
    errors.push(errorMsg);
    return { synced, errors };
  }
}

// Sync a single category (for webhook updates)
async function syncSingleCategory(env: Env, categoryId: number): Promise<SyncedCategory> {
  const client = new WooCommerceClient(
    env.WC_STORE_URL,
    env.WC_CONSUMER_KEY,
    env.WC_CONSUMER_SECRET
  );

  const category = await client.fetchCategory(categoryId);
  const syncedCategory = transformCategory(category);

  // Store in KV
  await env.PRODUCTS_KV.put(
    `category:${category.id}`,
    JSON.stringify(syncedCategory)
  );
  await env.PRODUCTS_KV.put(
    `category:slug:${category.slug}`,
    JSON.stringify(syncedCategory)
  );

  // Cache category image if it exists
  if (category.image?.src && category.slug) {
    await syncImageToKV(env.PRODUCTS_KV, category.image.src, `category:${category.slug}`);
  }

  // Update index
  const indexStr = await env.PRODUCTS_KV.get('category:index');
  if (indexStr) {
    const index = JSON.parse(indexStr);
    const existingIndex = index.findIndex((c: any) => c.id === categoryId);
    const newEntry = {
      id: category.id,
      name: category.name,
      slug: category.slug,
      parent: category.parent,
      productCount: category.count,
    };

    if (existingIndex >= 0) {
      index[existingIndex] = newEntry;
    } else {
      index.push(newEntry);
    }

    await env.PRODUCTS_KV.put('category:index', JSON.stringify(index));
  }

  return syncedCategory;
}

// Delete a category from KV
async function deleteCategory(env: Env, categoryId: number): Promise<void> {
  // Get category to find slug
  const categoryStr = await env.PRODUCTS_KV.get(`category:${categoryId}`);
  if (categoryStr) {
    const category = JSON.parse(categoryStr);
    // Delete by slug
    await env.PRODUCTS_KV.delete(`category:slug:${category.slug}`);
    // Delete image
    await env.PRODUCTS_KV.delete(`image:category:${category.slug}`);
  }

  // Delete by ID
  await env.PRODUCTS_KV.delete(`category:${categoryId}`);

  // Update index
  const indexStr = await env.PRODUCTS_KV.get('category:index');
  if (indexStr) {
    const index = JSON.parse(indexStr);
    const filtered = index.filter((c: any) => c.id !== categoryId);
    await env.PRODUCTS_KV.put('category:index', JSON.stringify(filtered));
  }
}

// ============================================
// BLOG POST SYNC FUNCTIONS
// ============================================

// Transform WordPress post to synced format
function transformPost(post: WPPost): SyncedPost {
  // Extract author from embedded data
  const authorData = post._embedded?.author?.[0];
  const author = {
    id: authorData?.id || post.author,
    name: authorData?.name || 'Unknown',
    avatar: authorData?.avatar_urls?.['96'] || authorData?.avatar_urls?.['48'] || null,
  };

  // Extract featured image from embedded data
  const mediaData = post._embedded?.['wp:featuredmedia']?.[0];
  const featuredImage = mediaData?.source_url || null;
  // Get medium or large size if available for better performance
  const featuredImageMedium = mediaData?.media_details?.sizes?.['medium_large']?.source_url
    || mediaData?.media_details?.sizes?.['large']?.source_url
    || featuredImage;

  // Extract categories and tags from embedded terms
  const terms = post._embedded?.['wp:term'] || [];
  const categories = terms[0]?.map((t: any) => ({ id: t.id, name: t.name, slug: t.slug })) || [];
  const tags = terms[1]?.map((t: any) => ({ id: t.id, name: t.name, slug: t.slug })) || [];

  // Clean excerpt (remove HTML tags and extra whitespace)
  const cleanExcerpt = post.excerpt.rendered
    .replace(/<[^>]*>/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  return {
    id: post.id,
    title: post.title.rendered,
    slug: post.slug,
    date: post.date,
    modified: post.modified,
    excerpt: cleanExcerpt,
    content: post.content.rendered,
    author,
    featuredImage: featuredImageMedium,
    localFeaturedImage: post.slug ? `${WORKER_URL}/post-image/${post.slug}` : null,
    categories,
    tags,
    synced_at: new Date().toISOString(),
  };
}

// Sync all blog posts
async function syncAllPosts(env: Env): Promise<{ synced: number; errors: string[] }> {
  const client = new WooCommerceClient(
    env.WC_STORE_URL,
    env.WC_CONSUMER_KEY,
    env.WC_CONSUMER_SECRET
  );

  const errors: string[] = [];
  let synced = 0;

  try {
    console.log('Fetching all blog posts...');
    const posts = await client.fetchAllPosts();
    console.log(`Found ${posts.length} posts`);

    // Build post index
    const postIndex: Array<{ id: number; title: string; slug: string; date: string; excerpt: string; featuredImage: string | null }> = [];

    for (const post of posts) {
      try {
        console.log(`Syncing post ${post.id}: ${post.title.rendered}`);

        const syncedPost = transformPost(post);

        // Store in KV by ID
        await env.PRODUCTS_KV.put(
          `post:${post.id}`,
          JSON.stringify(syncedPost)
        );

        // Store by slug for easy lookup
        await env.PRODUCTS_KV.put(
          `post:slug:${post.slug}`,
          JSON.stringify(syncedPost)
        );

        // Cache featured image if it exists
        if (syncedPost.featuredImage && post.slug) {
          await syncImageToKV(env.PRODUCTS_KV, syncedPost.featuredImage, `post:${post.slug}`, 0, false, 'full', post.featured_media || undefined);
        }

        // Add to index
        postIndex.push({
          id: post.id,
          title: syncedPost.title,
          slug: post.slug,
          date: syncedPost.date,
          modified: syncedPost.modified || syncedPost.date,
          excerpt: syncedPost.excerpt.substring(0, 200) + (syncedPost.excerpt.length > 200 ? '...' : ''),
          featuredImage: syncedPost.localFeaturedImage,
        });

        synced++;
      } catch (error) {
        const errorMsg = `Error syncing post ${post.id}: ${error}`;
        console.error(errorMsg);
        errors.push(errorMsg);
      }
    }

    // Store post index (sorted by date, newest first)
    postIndex.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
    await env.PRODUCTS_KV.put('post:index', JSON.stringify(postIndex));

    // Store last sync timestamp for posts
    await env.PRODUCTS_KV.put('last_post_sync', new Date().toISOString());

    console.log(`Post sync complete. Synced ${synced} posts, ${errors.length} errors`);
    return { synced, errors };
  } catch (error) {
    const errorMsg = `Fatal post sync error: ${error}`;
    console.error(errorMsg);
    errors.push(errorMsg);
    return { synced, errors };
  }
}

// Sync a single blog post (for webhook updates)
async function syncSinglePost(env: Env, postId: number): Promise<SyncedPost | null> {
  const client = new WooCommerceClient(
    env.WC_STORE_URL,
    env.WC_CONSUMER_KEY,
    env.WC_CONSUMER_SECRET
  );

  try {
    const post = await client.fetchPost(postId);

    // If post is not published, remove from KV.
    // A null post means WordPress refused to serve it (401/403/404) — i.e. it was
    // scheduled, drafted, made private or deleted. That is the common case for
    // "we changed the publishing date", and it must evict just like an explicit
    // non-publish status would.
    if (!post || post.status !== 'publish') {
      const reason = post ? `status: ${post.status}` : 'no longer publicly visible';
      console.log(`Post ${postId} is not published (${reason}), removing from KV`);
      await deletePost(env, postId);
      return null;
    }

    const syncedPost = transformPost(post);

    // Store in KV
    await env.PRODUCTS_KV.put(
      `post:${post.id}`,
      JSON.stringify(syncedPost)
    );
    await env.PRODUCTS_KV.put(
      `post:slug:${post.slug}`,
      JSON.stringify(syncedPost)
    );

    // Cache featured image
    if (syncedPost.featuredImage && post.slug) {
      await syncImageToKV(env.PRODUCTS_KV, syncedPost.featuredImage, `post:${post.slug}`, 0, false, 'full', post.featured_media || undefined);
    }

    // Update index
    const indexStr = await env.PRODUCTS_KV.get('post:index');
    if (indexStr) {
      const index = JSON.parse(indexStr);
      const existingIndex = index.findIndex((p: any) => p.id === postId);
      const newEntry = {
        id: post.id,
        title: syncedPost.title,
        slug: post.slug,
        date: syncedPost.date,
        modified: syncedPost.modified || syncedPost.date,
        excerpt: syncedPost.excerpt.substring(0, 200) + (syncedPost.excerpt.length > 200 ? '...' : ''),
        featuredImage: syncedPost.localFeaturedImage,
      };

      if (existingIndex >= 0) {
        index[existingIndex] = newEntry;
      } else {
        index.push(newEntry);
      }

      // Re-sort by date
      index.sort((a: any, b: any) => new Date(b.date).getTime() - new Date(a.date).getTime());
      await env.PRODUCTS_KV.put('post:index', JSON.stringify(index));
    }

    return syncedPost;
  } catch (error) {
    console.error(`Error syncing single post ${postId}:`, error);
    return null;
  }
}

// Delete a blog post from KV
async function deletePost(env: Env, postId: number): Promise<void> {
  // Get post to find slug for image deletion
  const postStr = await env.PRODUCTS_KV.get(`post:${postId}`);
  if (postStr) {
    const post = JSON.parse(postStr);
    // Delete by slug
    await env.PRODUCTS_KV.delete(`post:slug:${post.slug}`);
    // Delete cached image
    await env.PRODUCTS_KV.delete(`image:post:${post.slug}`);
  }

  // Delete by ID
  await env.PRODUCTS_KV.delete(`post:${postId}`);

  // Update index
  const indexStr = await env.PRODUCTS_KV.get('post:index');
  if (indexStr) {
    const index = JSON.parse(indexStr);
    const filtered = index.filter((p: any) => p.id !== postId);
    await env.PRODUCTS_KV.put('post:index', JSON.stringify(filtered));
  }

  console.log(`Deleted post ${postId} from KV`);
}

// Debounce interval for site rebuilds (90 seconds)
const REBUILD_DEBOUNCE_MS = 90 * 1000;

// KV key set when a content change arrives inside the debounce window.
// The debounce used to just drop that change: if nothing else was edited
// afterwards, the site was never rebuilt and the edit stayed invisible
// (or, for an unpublished post, stayed visible) until the next unrelated
// change. The flag turns the debounce into "defer" instead of "discard".
//
// Deliberately NOT the existing 'rebuild_pending' key: that one means "the last
// GitHub dispatch failed" and drives /health, which returns 503 while it is set.
// Reusing it would mark the site degraded on every ordinary deferred rebuild.
const REBUILD_DIRTY_KEY = 'rebuild_dirty';

// Cron expressions allowed to run the full delta sync in scheduled().
// Anything else reaching scheduled() — i.e. the every-minute flush cron —
// only flushes a deferred rebuild and must never start a full sync.
const FULL_SYNC_CRONS = ['0 5 * * *'];

// Verify KV product count matches WooCommerce before allowing a rebuild.
async function verifyProductCounts(env: Env): Promise<{
  ok: boolean;
  kvCount: number;
  wpCount: number;
  reason: string;
}> {
  try {
    const indexStr = await env.PRODUCTS_KV.get('product:index');
    const kvCount = indexStr ? JSON.parse(indexStr).length : 0;

    const wpRes = await fetch(
      `${env.WC_STORE_URL}/wp-json/wc/v3/products?per_page=1&status=publish`,
      {
        headers: {
          'Authorization': `Basic ${btoa(`${env.WC_CONSUMER_KEY}:${env.WC_CONSUMER_SECRET}`)}`,
          'Content-Type': 'application/json',
        },
      }
    );

    if (!wpRes.ok) {
      return { ok: false, kvCount, wpCount: -1, reason: `WP API error: ${wpRes.status}` };
    }

    const wpCount = parseInt(wpRes.headers.get('X-WP-Total') || '0', 10);

    if (kvCount === 0) {
      return { ok: false, kvCount, wpCount, reason: 'KV index is empty — refusing to rebuild' };
    }

    const tolerance = Math.max(3, Math.ceil(wpCount * 0.05));
    const diff = Math.abs(kvCount - wpCount);

    if (diff > tolerance) {
      return {
        ok: false,
        kvCount,
        wpCount,
        reason: `Count mismatch: KV=${kvCount}, WP=${wpCount} (diff=${diff}, tolerance=${tolerance})`,
      };
    }

    return { ok: true, kvCount, wpCount, reason: `Counts verified: KV=${kvCount}, WP=${wpCount}` };
  } catch (error) {
    return { ok: false, kvCount: -1, wpCount: -1, reason: `Verification error: ${error}` };
  }
}

// ============================================
// CLIENT LOGOS SYNC — Fetch from WordPress, store images in R2, metadata in KV
// ============================================

interface ClientLogo {
  name: string;
  slug: string;
  image_url: string;
  row: number;
  order: number;
}

async function syncClientLogos(env: Env): Promise<{ success: boolean; count: number }> {
  // Fetch logos from WordPress REST API
  const wpUrl = `${env.WC_STORE_URL}/wp-json/hercules/v1/client-logos`;
  console.log(`Fetching client logos from ${wpUrl}`);

  const response = await fetch(wpUrl);
  if (!response.ok) {
    throw new Error(`Failed to fetch logos from WordPress: ${response.status} ${response.statusText}`);
  }

  const logos: ClientLogo[] = await response.json();
  console.log(`Received ${logos.length} logos from WordPress`);

  if (!env.CLIENT_LOGOS_BUCKET) {
    throw new Error('CLIENT_LOGOS_BUCKET R2 binding not configured');
  }

  // Sync each logo image to R2
  const syncedLogos: Array<{ name: string; slug: string; row: number; order: number; r2_key: string }> = [];

  for (const logo of logos) {
    try {
      // Determine expected R2 key
      const ext = logo.image_url.includes('.webp') ? 'webp' : logo.image_url.includes('.png') ? 'png' : 'webp';
      const r2Key = `logos/${logo.slug}.${ext}`;

      // Check if image already exists in R2 with same source URL (skip re-download)
      const existing = await env.CLIENT_LOGOS_BUCKET.head(r2Key);
      if (existing && existing.customMetadata?.originalUrl === logo.image_url) {
        // Image unchanged — skip download, just add to metadata
        syncedLogos.push({
          name: logo.name,
          slug: logo.slug,
          row: logo.row,
          order: logo.order,
          r2_key: r2Key,
        });
        continue;
      }

      // Download image from WordPress
      const imgResponse = await fetch(logo.image_url);
      if (!imgResponse.ok) {
        console.error(`Failed to download logo image for ${logo.name}: ${imgResponse.status}`);
        // If image exists in R2 already (maybe URL changed), still include in metadata
        if (existing) {
          syncedLogos.push({ name: logo.name, slug: logo.slug, row: logo.row, order: logo.order, r2_key: r2Key });
        }
        continue;
      }

      const contentType = imgResponse.headers.get('Content-Type') || 'image/png';
      const imageBuffer = await imgResponse.arrayBuffer();

      // Upload to R2
      await env.CLIENT_LOGOS_BUCKET.put(r2Key, imageBuffer, {
        httpMetadata: {
          contentType: contentType,
          cacheControl: 'public, max-age=604800',
        },
        customMetadata: {
          name: logo.name,
          originalUrl: logo.image_url,
          syncedAt: new Date().toISOString(),
        },
      });

      syncedLogos.push({
        name: logo.name,
        slug: logo.slug,
        row: logo.row,
        order: logo.order,
        r2_key: r2Key,
      });

      console.log(`Synced logo: ${logo.name} → R2:${r2Key}`);
    } catch (error) {
      console.error(`Error syncing logo ${logo.name}:`, error);
    }
  }

  // Store metadata in KV
  await env.PRODUCTS_KV.put('CLIENT_LOGOS', JSON.stringify(syncedLogos));
  console.log(`Stored ${syncedLogos.length} logo metadata entries in KV`);

  // Clean up R2: remove logos that are no longer in the list
  const currentSlugs = new Set(syncedLogos.map(l => l.slug));
  const listed = await env.CLIENT_LOGOS_BUCKET.list({ prefix: 'logos/' });
  for (const obj of listed.objects) {
    // Extract slug from key like "logos/my-client.webp"
    const keySlug = obj.key.replace('logos/', '').replace(/\.(webp|png|jpg|jpeg)$/, '');
    if (!currentSlugs.has(keySlug)) {
      await env.CLIENT_LOGOS_BUCKET.delete(obj.key);
      console.log(`Deleted orphaned logo from R2: ${obj.key}`);
    }
  }

  return { success: true, count: syncedLogos.length };
}

// Trigger GitHub Actions workflow to rebuild and deploy the site
// Uses workflow_dispatch API to trigger the deploy.yml workflow
// Prevents excessive rebuilds when multiple products are updated in quick succession
async function triggerSiteRebuild(env: Env): Promise<{ triggered: boolean; reason: string }> {
  // Skip if no GitHub token configured
  if (!env.GITHUB_TOKEN) {
    return { triggered: false, reason: 'No GITHUB_TOKEN configured' };
  }

  try {
    // Check for pending rebuild from a previous failed attempt — skip debounce if so
    const pendingRebuild = await env.PRODUCTS_KV.get('rebuild_pending');
    const lastRebuildStr = await env.PRODUCTS_KV.get('last_rebuild');
    const now = Date.now();

    if (!pendingRebuild && lastRebuildStr) {
      const lastRebuild = parseInt(lastRebuildStr, 10);
      const elapsed = now - lastRebuild;

      if (elapsed < REBUILD_DEBOUNCE_MS) {
        const remainingSeconds = Math.ceil((REBUILD_DEBOUNCE_MS - elapsed) / 1000);
        // Defer, don't discard — the flush cron picks this up once the window closes.
        await env.PRODUCTS_KV.put(REBUILD_DIRTY_KEY, now.toString());
        console.log(`Deferring rebuild - ${remainingSeconds}s remaining in debounce window`);
        return { triggered: false, reason: `Debounced (${remainingSeconds}s remaining), rebuild deferred` };
      }
    }

    // Trigger GitHub Actions workflow via workflow_dispatch
    const workflowUrl = `https://api.github.com/repos/${GITHUB_REPO}/actions/workflows/${GITHUB_WORKFLOW}/dispatches`;

    const response = await fetch(workflowUrl, {
      method: 'POST',
      headers: {
        'Accept': 'application/vnd.github.v3+json',
        'Authorization': `Bearer ${env.GITHUB_TOKEN}`,
        'Content-Type': 'application/json',
        'User-Agent': 'Hercules-Product-Sync-Worker',
      },
      body: JSON.stringify({
        ref: 'main',
        inputs: {
          reason: 'WooCommerce product sync webhook',
          // deploy.yml defaults `target` to staging, so omitting it sent every
          // content rebuild to hercules-de-staging and left production frozen at
          // the last push to main. The workflow still guards ref=main itself.
          target: 'production',
        },
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`GitHub workflow trigger failed: ${response.status} ${errorText}`);
      await env.PRODUCTS_KV.put('rebuild_pending', JSON.stringify({
        failed_at: now,
        attempts: pendingRebuild ? JSON.parse(pendingRebuild).attempts + 1 : 1,
        last_error: `${response.status}: ${errorText.substring(0, 200)}`,
      }));
      // rebuild_pending only bypasses the debounce on the *next* call, and nothing
      // makes that call until someone edits again. Mark it deferred so the flush
      // cron retries on its own.
      await env.PRODUCTS_KV.put(REBUILD_DIRTY_KEY, now.toString());
      return { triggered: false, reason: `GitHub API failed: ${response.status}` };
    }

    // Success — clear pending flag and set timestamp
    await env.PRODUCTS_KV.delete('rebuild_pending');
    // This build covers whatever was deferred earlier.
    await env.PRODUCTS_KV.delete(REBUILD_DIRTY_KEY);
    await env.PRODUCTS_KV.put('last_rebuild', now.toString());

    console.log('GitHub Actions workflow triggered successfully');
    return { triggered: true, reason: 'GitHub workflow triggered' };
  } catch (error) {
    console.error('Error triggering site rebuild:', error);
    try {
      await env.PRODUCTS_KV.put('rebuild_pending', JSON.stringify({
        failed_at: Date.now(),
        attempts: 1,
        last_error: String(error).substring(0, 200),
      }));
      await env.PRODUCTS_KV.put(REBUILD_DIRTY_KEY, Date.now().toString());
    } catch { /* KV unavailable — nothing further we can do here */ }
    return { triggered: false, reason: `Error: ${error}` };
  }
}

// Give up on a deferred rebuild after this long, so a persistently failing
// GitHub dispatch cannot retry every minute forever.
const REBUILD_DIRTY_MAX_AGE_MS = 24 * 60 * 60 * 1000;

// Runs on the every-minute cron. Rebuilds the site if a content change was
// deferred by the debounce (or lost to a failed dispatch) and the window has
// since closed. No-op — a single KV read — when nothing is pending.
async function flushDeferredRebuild(env: Env): Promise<{ flushed: boolean; reason: string }> {
  const dirty = await env.PRODUCTS_KV.get(REBUILD_DIRTY_KEY);
  if (!dirty) {
    return { flushed: false, reason: 'nothing deferred' };
  }

  const now = Date.now();
  const dirtyAt = parseInt(dirty, 10);

  if (Number.isFinite(dirtyAt) && now - dirtyAt > REBUILD_DIRTY_MAX_AGE_MS) {
    await env.PRODUCTS_KV.delete(REBUILD_DIRTY_KEY);
    console.error(`Abandoning deferred rebuild queued at ${new Date(dirtyAt).toISOString()} - older than 24h`);
    return { flushed: false, reason: 'deferred rebuild abandoned (>24h old)' };
  }

  const lastRebuildStr = await env.PRODUCTS_KV.get('last_rebuild');
  if (lastRebuildStr) {
    const elapsed = now - parseInt(lastRebuildStr, 10);
    if (elapsed < REBUILD_DEBOUNCE_MS) {
      return { flushed: false, reason: 'still inside debounce window' };
    }
  }

  // triggerSiteRebuild clears the flag on success and re-sets it on failure.
  const result = await triggerSiteRebuild(env);
  console.log(`Flushing deferred rebuild: ${result.reason}`);
  return { flushed: result.triggered, reason: result.reason };
}

// Verify webhook signature using HMAC-SHA256
async function verifyWebhookSignature(
  payload: string,
  signature: string,
  secret: string
): Promise<boolean> {
  if (!signature) return false;

  try {
    // WooCommerce sends base64-encoded HMAC-SHA256 signature
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );

    const signatureBuffer = await crypto.subtle.sign(
      'HMAC',
      key,
      encoder.encode(payload)
    );

    // Convert to base64
    const expectedSignature = btoa(
      String.fromCharCode(...new Uint8Array(signatureBuffer))
    );

    return signature === expectedSignature;
  } catch (error) {
    console.error('Signature verification error:', error);
    return false;
  }
}

// Request handler
export default {
  // HTTP request handler
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // CORS headers
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-WC-Webhook-Signature',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    // Webhook endpoint for product updates (create/update)
    if ((url.pathname === '/webhook/product-update' || url.pathname === '/webhook/product-create') && request.method === 'POST') {
      try {
        const signature = request.headers.get('X-WC-Webhook-Signature') || '';
        const payload = await request.text();

        // Verify HMAC-SHA256 signature
        const isValid = await verifyWebhookSignature(payload, signature, env.WEBHOOK_SECRET);
        if (!isValid) {
          console.log('Invalid webhook signature received');
          return new Response('Invalid signature', { status: 401 });
        }

        const data = JSON.parse(payload);
        const productId = data.id;

        if (!productId) {
          return new Response('Missing product ID', { status: 400 });
        }

        console.log(`Webhook received: syncing product ${productId}`);

        // Run the sync in the background. The rebuild is triggered as soon as the
        // index is written (before image caching): image-heavy products can die
        // inside the image loop and would otherwise never rebuild. The second
        // trigger after the sync is then usually a no-op thanks to the 90s
        // debounce (deferred rebuilds are flushed later).
        ctx.waitUntil(
          syncSingleProduct(env, productId, async () => {
            const early = await triggerSiteRebuild(env);
            console.log(`Early rebuild result for product ${productId}: ${early.reason}`);
          })
            .then(() => {
              console.log(`Product ${productId} sync complete`);
              return triggerSiteRebuild(env);
            })
            .catch(error => {
              console.error(`Product ${productId} sync failed:`, error);
            })
        );

        return new Response(JSON.stringify({ success: true, productId, action: 'sync' }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      } catch (error) {
        console.error('Webhook error:', error);
        return new Response(JSON.stringify({ error: String(error) }), {
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    // Batch product sync — syncs multiple products then triggers a single rebuild
    if (url.pathname === '/webhook/batch-product-sync' && request.method === 'POST') {
      try {
        const signature = request.headers.get('X-WC-Webhook-Signature') || '';
        const payload = await request.text();

        const isValid = await verifyWebhookSignature(payload, signature, env.WEBHOOK_SECRET);
        if (!isValid) {
          return new Response('Invalid signature', { status: 401 });
        }

        const data = JSON.parse(payload);
        const productIds: number[] = data.product_ids || [];

        console.log(`Batch sync: ${productIds.length} products (source: ${data.source})`);

        // Run syncs and rebuild in PARALLEL to avoid ctx.waitUntil() 30s timeout
        ctx.waitUntil(
          Promise.all([
            ...productIds.map(id => syncSingleProduct(env, id).catch(e => {
              console.error(`Failed to sync product ${id}:`, e);
              return null;
            })),
            triggerSiteRebuild(env)
              .then(result => console.log(`Batch rebuild result: ${result.reason}`))
              .catch(error => console.error(`Batch rebuild error:`, error)),
          ])
        );

        return new Response(JSON.stringify({ success: true, count: productIds.length }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      } catch (error) {
        console.error('Batch sync error:', error);
        return new Response(JSON.stringify({ error: String(error) }), {
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    // Webhook endpoint for product deletion
    if (url.pathname === '/webhook/product-delete' && request.method === 'POST') {
      try {
        const signature = request.headers.get('X-WC-Webhook-Signature') || '';
        const payload = await request.text();

        // Verify HMAC-SHA256 signature
        const isValid = await verifyWebhookSignature(payload, signature, env.WEBHOOK_SECRET);
        if (!isValid) {
          console.log('Invalid webhook signature received');
          return new Response('Invalid signature', { status: 401 });
        }

        const data = JSON.parse(payload);
        const productId = data.id;

        if (!productId) {
          return new Response('Missing product ID', { status: 400 });
        }

        console.log(`Webhook received: deleting product ${productId}`);

        // Delete product from KV (including slug and cached image)
        await deleteProduct(env, productId);

        // Trigger site rebuild (debounced)
        ctx.waitUntil(triggerSiteRebuild(env));

        return new Response(JSON.stringify({ success: true, productId, action: 'delete' }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      } catch (error) {
        console.error('Webhook delete error:', error);
        return new Response(JSON.stringify({ error: String(error) }), {
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    // Webhook endpoint for category updates (create/update)
    if ((url.pathname === '/webhook/category-update' || url.pathname === '/webhook/category-create') && request.method === 'POST') {
      try {
        const signature = request.headers.get('X-WC-Webhook-Signature') || '';
        const payload = await request.text();

        // Verify HMAC-SHA256 signature
        const isValid = await verifyWebhookSignature(payload, signature, env.WEBHOOK_SECRET);
        if (!isValid) {
          console.log('Invalid webhook signature received');
          return new Response('Invalid signature', { status: 401 });
        }

        const data = JSON.parse(payload);
        const categoryId = data.id;

        if (!categoryId) {
          return new Response('Missing category ID', { status: 400 });
        }

        console.log(`Webhook received: syncing category ${categoryId}`);

        // Sync category to KV first, THEN trigger rebuild
        ctx.waitUntil(
          syncSingleCategory(env, categoryId).then(() => triggerSiteRebuild(env))
        );

        return new Response(JSON.stringify({ success: true, categoryId, action: 'sync' }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      } catch (error) {
        console.error('Category webhook error:', error);
        return new Response(JSON.stringify({ error: String(error) }), {
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    // Webhook endpoint for category deletion
    if (url.pathname === '/webhook/category-delete' && request.method === 'POST') {
      try {
        const signature = request.headers.get('X-WC-Webhook-Signature') || '';
        const payload = await request.text();

        // Verify HMAC-SHA256 signature
        const isValid = await verifyWebhookSignature(payload, signature, env.WEBHOOK_SECRET);
        if (!isValid) {
          console.log('Invalid webhook signature received');
          return new Response('Invalid signature', { status: 401 });
        }

        const data = JSON.parse(payload);
        const categoryId = data.id;

        if (!categoryId) {
          return new Response('Missing category ID', { status: 400 });
        }

        console.log(`Webhook received: deleting category ${categoryId}`);

        // Delete category from KV
        await deleteCategory(env, categoryId);

        // Trigger site rebuild (debounced)
        ctx.waitUntil(triggerSiteRebuild(env));

        return new Response(JSON.stringify({ success: true, categoryId, action: 'delete' }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      } catch (error) {
        console.error('Category webhook delete error:', error);
        return new Response(JSON.stringify({ error: String(error) }), {
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    // Webhook endpoint for attribute term changes (flush all product-config cache)
    if (url.pathname === '/webhook/attribute-term-update' && request.method === 'POST') {
      try {
        const signature = request.headers.get('X-WC-Webhook-Signature') || '';
        const payload = await request.text();

        // Verify HMAC-SHA256 signature
        const isValid = await verifyWebhookSignature(payload, signature, env.WEBHOOK_SECRET);
        if (!isValid) {
          console.log('Invalid webhook signature received');
          return new Response('Invalid signature', { status: 401 });
        }

        // Flush all product-config:* keys so the next configurator load re-fetches fresh data
        const listed = await env.PRODUCTS_KV.list({ prefix: 'product-config:' });
        await Promise.all(listed.keys.map(k => env.PRODUCTS_KV.delete(k.name)));

        console.log(`Attribute term change: flushed ${listed.keys.length} product-config cache keys`);

        return new Response(JSON.stringify({ success: true, flushed: listed.keys.length }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      } catch (error) {
        console.error('Attribute term update webhook error:', error);
        return new Response(JSON.stringify({ error: String(error) }), {
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    // ============================================
    // BLOG POST WEBHOOK ENDPOINTS
    // ============================================

    // Webhook endpoint for blog post updates (create/update)
    if ((url.pathname === '/webhook/post-update' || url.pathname === '/webhook/post-create') && request.method === 'POST') {
      try {
        const signature = request.headers.get('X-WC-Webhook-Signature') || '';
        const payload = await request.text();

        // Verify HMAC-SHA256 signature
        const isValid = await verifyWebhookSignature(payload, signature, env.WEBHOOK_SECRET);
        if (!isValid) {
          console.log('Invalid webhook signature received');
          return new Response('Invalid signature', { status: 401 });
        }

        const data = JSON.parse(payload);
        const postId = data.id || data.post_id;

        if (!postId) {
          return new Response('Missing post ID', { status: 400 });
        }

        console.log(`Webhook received: syncing post ${postId}`);

        // Sync post to KV first, THEN trigger rebuild
        ctx.waitUntil(
          syncSinglePost(env, postId).then(() => triggerSiteRebuild(env))
        );

        return new Response(JSON.stringify({ success: true, postId, action: 'sync' }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      } catch (error) {
        console.error('Post webhook error:', error);
        return new Response(JSON.stringify({ error: String(error) }), {
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    // Webhook endpoint for blog post deletion
    if (url.pathname === '/webhook/post-delete' && request.method === 'POST') {
      try {
        const signature = request.headers.get('X-WC-Webhook-Signature') || '';
        const payload = await request.text();

        // Verify HMAC-SHA256 signature
        const isValid = await verifyWebhookSignature(payload, signature, env.WEBHOOK_SECRET);
        if (!isValid) {
          console.log('Invalid webhook signature received');
          return new Response('Invalid signature', { status: 401 });
        }

        const data = JSON.parse(payload);
        const postId = data.id || data.post_id;

        if (!postId) {
          return new Response('Missing post ID', { status: 400 });
        }

        console.log(`Webhook received: deleting post ${postId}`);

        // Delete post from KV
        await deletePost(env, postId);

        // Trigger site rebuild (debounced)
        ctx.waitUntil(triggerSiteRebuild(env));

        return new Response(JSON.stringify({ success: true, postId, action: 'delete' }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      } catch (error) {
        console.error('Post webhook delete error:', error);
        return new Response(JSON.stringify({ error: String(error) }), {
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    // Manual sync trigger (protected) - supports batching with offset
    // Use ?force_images=true to re-download all images (for upgrading image sizes)
    if (url.pathname === '/sync' && request.method === 'POST') {
      const authHeader = request.headers.get('Authorization');
      if (authHeader !== `Bearer ${env.WEBHOOK_SECRET}`) {
        return new Response('Unauthorized', { status: 401 });
      }

      // Get offset from query string for batch syncing
      const offset = parseInt(url.searchParams.get('offset') || '0', 10);
      const forceImages = url.searchParams.get('force_images') === 'true';
      const forceIndex = url.searchParams.get('force_index') === 'true';
      const result = await syncAllProducts(env, offset, forceImages, forceIndex);
      return new Response(JSON.stringify(result), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Manual category sync trigger (protected)
    if (url.pathname === '/sync-categories' && request.method === 'POST') {
      const authHeader = request.headers.get('Authorization');
      if (authHeader !== `Bearer ${env.WEBHOOK_SECRET}`) {
        return new Response('Unauthorized', { status: 401 });
      }

      const result = await syncAllCategories(env);
      return new Response(JSON.stringify(result), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Manual blog posts sync trigger (protected)
    if (url.pathname === '/sync-posts' && request.method === 'POST') {
      const authHeader = request.headers.get('Authorization');
      if (authHeader !== `Bearer ${env.WEBHOOK_SECRET}`) {
        return new Response('Unauthorized', { status: 401 });
      }

      const result = await syncAllPosts(env);
      return new Response(JSON.stringify(result), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Debug: Test single image fetch and full sync process
    if (url.pathname === '/test-image-fetch' && request.method === 'POST') {
      const authHeader = request.headers.get('Authorization');
      if (authHeader !== `Bearer ${env.WEBHOOK_SECRET}`) {
        return new Response('Unauthorized', { status: 401 });
      }

      const testUrl = url.searchParams.get('url') || 'https://staging.hercules-merchandise.de/wp-content/uploads/2025/08/Hercules-Merchandise-Jacquard-Woven-Towel-1-300x300.webp';
      const testSync = url.searchParams.get('sync') === 'true';

      try {
        const response = await fetch(testUrl, {
          headers: { 'User-Agent': 'Hercules-Product-Sync/1.0' },
        });

        const buffer = await response.arrayBuffer();

        const result: any = {
          url: testUrl,
          status: response.status,
          statusText: response.statusText,
          contentType: response.headers.get('content-type'),
          contentLength: response.headers.get('content-length'),
          actualSize: buffer.byteLength,
          ok: response.ok,
        };

        // Try full sync process if requested
        if (testSync && response.ok) {
          try {
            // Chunked base64 conversion
            const bytes = new Uint8Array(buffer);
            const chunkSize = 0x8000;
            let binaryString = '';
            for (let i = 0; i < bytes.length; i += chunkSize) {
              const chunk = bytes.subarray(i, i + chunkSize);
              binaryString += String.fromCharCode.apply(null, Array.from(chunk));
            }
            const base64Image = btoa(binaryString);

            result.base64Length = base64Image.length;
            result.base64Preview = base64Image.substring(0, 50) + '...';

            // Try to store in KV
            const testKey = 'test:image:debug';
            await env.PRODUCTS_KV.put(testKey, base64Image, {
              metadata: { contentType: 'image/webp', originalUrl: testUrl, syncedAt: new Date().toISOString() },
            });

            result.kvStored = true;
            result.kvKey = testKey;

            // Verify retrieval
            const retrieved = await env.PRODUCTS_KV.get(testKey);
            result.kvRetrieved = retrieved !== null;
            result.kvRetrievedLength = retrieved?.length || 0;
          } catch (syncError) {
            result.syncError = syncError instanceof Error ? syncError.message : String(syncError);
            result.syncErrorStack = syncError instanceof Error ? syncError.stack : undefined;
          }
        }

        return new Response(JSON.stringify(result, null, 2), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      } catch (error) {
        return new Response(JSON.stringify({
          url: testUrl,
          error: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined,
        }), {
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    // Resync all images as WebP (force re-download and convert)
    // Use ?offset=N for pagination (default batch size: 10 products)
    if (url.pathname === '/resync-images' && request.method === 'POST') {
      const authHeader = request.headers.get('Authorization');
      if (authHeader !== `Bearer ${env.WEBHOOK_SECRET}`) {
        return new Response('Unauthorized', { status: 401 });
      }

      const offset = parseInt(url.searchParams.get('offset') || '0', 10);
      const batchSize = 1; // 1 product per batch to allow more images per product

      try {
        // Get all products from index
        const indexStr = await env.PRODUCTS_KV.get('product:index');
        if (!indexStr) {
          return new Response(JSON.stringify({
            success: false,
            error: 'No products found in index'
          }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }

        const allProducts = JSON.parse(indexStr) as Array<{ id: number; name: string; slug: string }>;
        const totalProducts = allProducts.length;
        const productsToSync = allProducts.slice(offset, offset + batchSize);

        let imagesSynced = 0;
        let imagesFailed = 0;
        const results: Array<{ slug: string; images: number; failed: number }> = [];

        for (const product of productsToSync) {
          // Get full product data to access images array
          const productStr = await env.PRODUCTS_KV.get(`product:slug:${product.slug}`);
          if (!productStr) continue;

          const productData = JSON.parse(productStr);
          const images = productData.images || [];
          let productImagesSynced = 0;
          let productImagesFailed = 0;

          // Sync each image with force refresh (WebP conversion)
          // With batchSize=1, we can sync up to 10 images per product
          // 10 images × 2 sizes × 2 fetches (WebP fallback) = 40 subrequests max (within 50 limit)
          for (let i = 0; i < images.length && i < 10; i++) {
            const imageUrl = images[i].src || images[i].local_src;
            if (!imageUrl) continue;

            // Sync main size (361x361) for category cards - exact display size
            const mainUrl = imageUrl.replace(/(\.[^.]+)$/, '-361x361$1');
            const fullSuccess = await syncImageToKV(
              env.PRODUCTS_KV,
              mainUrl,
              product.slug,
              i,
              true, // forceRefresh
              'full',
              images[i].id
            );

            // Sync thumbnail (100x100) for thumbnail carousels - displayed at 83px
            const thumbUrl = imageUrl.replace(/(\.[^.]+)$/, '-100x100$1');
            const thumbSuccess = await syncImageToKV(
              env.PRODUCTS_KV,
              thumbUrl,
              product.slug,
              i,
              true, // forceRefresh
              'thumb',
              images[i].id
            );

            if (fullSuccess || thumbSuccess) {
              productImagesSynced++;
              imagesSynced++;
            } else {
              productImagesFailed++;
              imagesFailed++;
            }
          }

          results.push({
            slug: product.slug,
            images: productImagesSynced,
            failed: productImagesFailed
          });
        }

        const hasMore = offset + batchSize < totalProducts;
        const nextOffset = hasMore ? offset + batchSize : null;

        return new Response(JSON.stringify({
          success: true,
          batch: {
            offset,
            batchSize,
            processed: productsToSync.length,
            totalProducts
          },
          images: {
            synced: imagesSynced,
            failed: imagesFailed
          },
          results,
          hasMore,
          nextOffset,
          message: hasMore
            ? `Processed ${productsToSync.length} products. Run again with offset=${nextOffset} to continue.`
            : `Complete! All ${totalProducts} products processed.`
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });

      } catch (error) {
        return new Response(JSON.stringify({
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error'
        }), {
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    // Resync images for a specific product by slug (targeted resync)
    // Use POST /resync-product-images/{slug} to force resync one product's images
    if (url.pathname.startsWith('/resync-product-images/') && request.method === 'POST') {
      const authHeader = request.headers.get('Authorization');
      if (authHeader !== `Bearer ${env.WEBHOOK_SECRET}`) {
        return new Response('Unauthorized', { status: 401 });
      }

      const slug = url.pathname.replace('/resync-product-images/', '');
      if (!slug) {
        return new Response(JSON.stringify({ success: false, error: 'Missing product slug' }), {
          status: 400,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      try {
        // Get full product data
        const productStr = await env.PRODUCTS_KV.get(`product:slug:${slug}`);
        if (!productStr) {
          return new Response(JSON.stringify({ success: false, error: 'Product not found' }), {
            status: 404,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }

        const product = JSON.parse(productStr);
        const images = product.images || [];
        let imagesSynced = 0;
        let imagesFailed = 0;
        const imageResults: Array<{ index: number; mainSuccess: boolean; thumbSuccess: boolean; mainSize?: string; thumbSize?: string }> = [];

        // Sync each image with force refresh
        // Max 5 images per product to stay within subrequest limits
        for (let i = 0; i < images.length && i < 5; i++) {
          const imageUrl = images[i].src || images[i].local_src;
          if (!imageUrl) continue;

          // Sync main size (361x361) for category cards - exact display size
          const mainUrl = imageUrl.replace(/(\.[^.]+)$/, '-361x361$1');
          const mainSuccess = await syncImageToKV(
            env.PRODUCTS_KV,
            mainUrl,
            slug,
            i,
            true, // forceRefresh
            'full',
            images[i].id
          );

          // Sync thumbnail (100x100) for thumbnail carousels - displayed at 83px
          const thumbUrl = imageUrl.replace(/(\.[^.]+)$/, '-100x100$1');
          const thumbSuccess = await syncImageToKV(
            env.PRODUCTS_KV,
            thumbUrl,
            slug,
            i,
            true, // forceRefresh
            'thumb',
            images[i].id
          );

          imageResults.push({
            index: i,
            mainSuccess,
            thumbSuccess,
            mainSize: mainSuccess ? '361x361' : undefined,
            thumbSize: thumbSuccess ? '100x100' : undefined
          });

          if (mainSuccess) imagesSynced++;
          if (thumbSuccess) imagesSynced++;
          if (!mainSuccess) imagesFailed++;
          if (!thumbSuccess) imagesFailed++;
        }

        return new Response(JSON.stringify({
          success: true,
          slug,
          productName: product.name,
          images: {
            total: images.length,
            processed: Math.min(images.length, 5),
            synced: imagesSynced,
            failed: imagesFailed
          },
          results: imageResults
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });

      } catch (error) {
        return new Response(JSON.stringify({
          success: false,
          slug,
          error: error instanceof Error ? error.message : 'Unknown error'
        }), {
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    // Get product by ID or slug
    if (url.pathname.startsWith('/product/')) {
      const identifier = url.pathname.replace('/product/', '');

      let productStr: string | null = null;
      if (/^\d+$/.test(identifier)) {
        productStr = await env.PRODUCTS_KV.get(`product:${identifier}`);
      } else {
        productStr = await env.PRODUCTS_KV.get(`product:slug:${identifier}`);
      }

      if (!productStr) {
        return new Response('Product not found', { status: 404 });
      }

      // Parse and add local image URLs
      const product = JSON.parse(productStr);

      // Block missive-only products from website (CRM passes include_missive=true)
      const includeMissive = url.searchParams.get('include_missive') === 'true';
      if (product.missive_only && !includeMissive) {
        return new Response('Product not found', { status: 404 });
      }
      if (product.slug) {
        const v = product.images?.[0]?.id;
        product.localThumbnail = `${WORKER_URL}/image/${product.slug}${v ? `?v=${v}` : ''}`;
      }

      return new Response(JSON.stringify(product), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Get all products (index only - lightweight)
    if (url.pathname === '/products') {
      const indexStr = await env.PRODUCTS_KV.get('product:index');
      const index = indexStr ? JSON.parse(indexStr) : [];
      // Exclude missive-only products from website listings (CRM passes include_missive=true)
      const includeMissive = url.searchParams.get('include_missive') === 'true';
      const filtered = includeMissive ? index : index.filter((p: any) => !p.missive_only);
      return new Response(JSON.stringify(filtered), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Get all products with full data (for build optimization)
    if (url.pathname === '/products-full') {
      const indexStr = await env.PRODUCTS_KV.get('product:index');
      if (!indexStr) {
        return new Response('[]', {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      const index = JSON.parse(indexStr);
      // Exclude missive-only products from website builds (CRM passes include_missive=true)
      const includeMissive = url.searchParams.get('include_missive') === 'true';
      const filtered = includeMissive ? index : index.filter((p: any) => !p.missive_only);
      const products = await Promise.all(
        filtered.map(async (p: any) => {
          const productStr = await env.PRODUCTS_KV.get(`product:${p.id}`);
          return productStr ? JSON.parse(productStr) : null;
        })
      );

      return new Response(JSON.stringify(products.filter(Boolean)), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Get products by category with full data (optimized for collection pages)
    if (url.pathname.startsWith('/products-by-category/')) {
      const categorySlug = url.pathname.replace('/products-by-category/', '');

      const indexStr = await env.PRODUCTS_KV.get('product:index');
      if (!indexStr) {
        return new Response('[]', {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      const index = JSON.parse(indexStr);
      // Filter products by category from index
      const categoryProducts = index.filter((p: any) =>
        p.categories?.includes(categorySlug) && !p.missive_only
      );

      // Fetch full product data for matching products
      const products = await Promise.all(
        categoryProducts.map(async (p: any) => {
          const productStr = await env.PRODUCTS_KV.get(`product:${p.id}`);
          return productStr ? JSON.parse(productStr) : null;
        })
      );

      return new Response(JSON.stringify(products.filter(Boolean)), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Get product configuration for steps form (Pearl WC Steps data)
    // Always fetches fresh from WordPress — no KV cache so admin changes reflect immediately
    if (url.pathname.startsWith('/product-config/')) {
      const identifier = url.pathname.replace('/product-config/', '');

      // Always fetch fresh from WordPress (no KV cache — settings must reflect immediately)
      const wpUrl = identifier.match(/^\d+$/)
        ? `${env.WC_STORE_URL}/wp-json/hercules/v1/product-config/${identifier}`
        : `${env.WC_STORE_URL}/wp-json/hercules/v1/product-config-by-slug/${identifier}`;
      let configStr: string | null = null;

      try {
          const response = await fetch(wpUrl, {
            headers: {
              'Content-Type': 'application/json',
              'User-Agent': 'Hercules-Product-Sync-Worker/1.0',
            },
            cf: { cacheTtl: 0 },
          });

          if (!response.ok) {
            const errorText = await response.text();
            console.error(`WordPress API error: ${response.status} - ${errorText}`);
            return new Response(JSON.stringify({
              error: 'Product config not found',
              status: response.status,
              wpUrl: wpUrl,
              details: errorText.substring(0, 200)
            }), {
              status: 404,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' }
            });
          }

          const config = await response.json();

          // Normalize addon options: convert object-based options to arrays
          if (config.addons && Array.isArray(config.addons)) {
            config.addons = config.addons.map((addon: any) => {
              if (addon.options && typeof addon.options === 'object' && !Array.isArray(addon.options)) {
                addon.options = Object.values(addon.options);
              }
              if (!Array.isArray(addon.options)) {
                addon.options = [];
              }
              return addon;
            });
          }

          configStr = JSON.stringify(config);

          // No KV caching for product-config — always serve fresh from WP
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : 'Unknown error';
          console.error('Error fetching product config:', errorMessage);
          return new Response(JSON.stringify({
            error: 'Error fetching product config',
            message: errorMessage,
            wpUrl: wpUrl
          }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }

      return new Response(configStr, {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Get categories (new format with index)
    if (url.pathname === '/categories') {
      const index = await env.PRODUCTS_KV.get('category:index');
      return new Response(index || '[]', {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Get category by ID or slug
    if (url.pathname.startsWith('/category/')) {
      const identifier = url.pathname.replace('/category/', '');

      let categoryStr: string | null = null;
      if (/^\d+$/.test(identifier)) {
        categoryStr = await env.PRODUCTS_KV.get(`category:${identifier}`);
      } else {
        categoryStr = await env.PRODUCTS_KV.get(`category:slug:${identifier}`);
      }

      if (!categoryStr) {
        return new Response('Category not found', { status: 404 });
      }

      return new Response(categoryStr, {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // ============================================
    // BLOG POST API ENDPOINTS
    // ============================================

    // Get all blog posts (index)
    if (url.pathname === '/posts') {
      const index = await env.PRODUCTS_KV.get('post:index');
      return new Response(index || '[]', {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Get blog post by ID or slug
    if (url.pathname.startsWith('/post/')) {
      const identifier = url.pathname.replace('/post/', '');

      let postStr: string | null = null;
      if (/^\d+$/.test(identifier)) {
        postStr = await env.PRODUCTS_KV.get(`post:${identifier}`);
      } else {
        postStr = await env.PRODUCTS_KV.get(`post:slug:${identifier}`);
      }

      if (!postStr) {
        return new Response('Post not found', { status: 404 });
      }

      return new Response(postStr, {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Serve cached blog post featured images
    if (url.pathname.startsWith('/post-image/')) {
      const slug = url.pathname.replace('/post-image/', '');

      if (!slug) {
        return new Response('Missing post slug', { status: 400 });
      }

      // Get image from KV with metadata (post images are stored with 'post:' prefix)
      const { value: base64Image, metadata } = await env.PRODUCTS_KV.getWithMetadata<{
        contentType: string;
        originalUrl: string;
        syncedAt: string;
      }>(`image:post:${slug}`);

      if (!base64Image) {
        // Image not cached - try to get original URL from post data and redirect
        const post = await env.PRODUCTS_KV.get<SyncedPost>(`post:slug:${slug}`, 'json');
        if (post && post.featuredImage) {
          // Redirect to original WordPress image
          return Response.redirect(post.featuredImage, 302);
        }
        return new Response('Post image not found', { status: 404 });
      }

      // Decode base64 to binary
      const binaryString = atob(base64Image);
      const bytes = new Uint8Array(binaryString.length);
      for (let i = 0; i < binaryString.length; i++) {
        bytes[i] = binaryString.charCodeAt(i);
      }

      // Return image with caching headers
      return new Response(bytes, {
        headers: {
          'Content-Type': metadata?.contentType || 'image/jpeg',
          'Cache-Control': 'public, max-age=86400', // Cache for 24 hours (images can change on product update)
          'Access-Control-Allow-Origin': '*',
        },
      });
    }

    // Health check endpoint (machine-parseable, returns 503 if degraded)
    if (url.pathname === '/health') {
      const lastSync = await env.PRODUCTS_KV.get('last_sync');
      const lastRebuild = await env.PRODUCTS_KV.get('last_rebuild');
      const pendingRebuild = await env.PRODUCTS_KV.get('rebuild_pending');
      const productIndex = await env.PRODUCTS_KV.get('product:index');
      const now = Date.now();

      const lastSyncAge = lastSync ? now - new Date(lastSync).getTime() : Infinity;
      const syncStale = lastSyncAge > 26 * 60 * 60 * 1000;
      const hasPendingRebuild = !!pendingRebuild;
      const productCount = productIndex ? JSON.parse(productIndex).length : 0;

      const healthy = !syncStale && !hasPendingRebuild && productCount > 0;

      return new Response(JSON.stringify({
        status: healthy ? 'healthy' : 'degraded',
        checks: {
          last_sync_age_hours: Math.round(lastSyncAge / 3600000 * 10) / 10,
          sync_stale: syncStale,
          pending_rebuild: hasPendingRebuild,
          pending_rebuild_details: pendingRebuild ? JSON.parse(pendingRebuild) : null,
          product_count: productCount,
          github_token_configured: !!env.GITHUB_TOKEN,
        },
        timestamp: new Date().toISOString(),
      }), {
        status: healthy ? 200 : 503,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Get sync status
    if (url.pathname === '/status') {
      const lastSync = await env.PRODUCTS_KV.get('last_sync');
      const lastPostSync = await env.PRODUCTS_KV.get('last_post_sync');
      const lastDeltaSync = await env.PRODUCTS_KV.get('last_delta_sync');
      const lastRebuild = await env.PRODUCTS_KV.get('last_rebuild');
      const deferredRebuild = await env.PRODUCTS_KV.get(REBUILD_DIRTY_KEY);
      const hasGithubToken = !!env.GITHUB_TOKEN;
      return new Response(JSON.stringify({
        last_sync: lastSync,
        last_post_sync: lastPostSync,
        last_delta_sync: lastDeltaSync,
        last_rebuild: lastRebuild,
        last_rebuild_date: lastRebuild ? new Date(parseInt(lastRebuild)).toISOString() : null,
        deferred_rebuild_pending: !!deferredRebuild,
        deferred_rebuild_since: deferredRebuild ? new Date(parseInt(deferredRebuild)).toISOString() : null,
        github_token_configured: hasGithubToken,
        current_time: Date.now(),
        current_time_iso: new Date().toISOString(),
      }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Manual rebuild trigger (for testing)
    if (url.pathname === '/trigger-rebuild' && request.method === 'POST') {
      const authHeader = request.headers.get('Authorization');
      if (authHeader !== `Bearer ${env.WEBHOOK_SECRET}`) {
        return new Response('Unauthorized', { status: 401 });
      }

      // Verify product counts before rebuilding (skip with ?skip_verify=true)
      const skipVerify = url.searchParams.get('skip_verify') === 'true';
      if (!skipVerify) {
        const verification = await verifyProductCounts(env);
        if (!verification.ok) {
          return new Response(JSON.stringify({
            triggered: false,
            reason: `REBUILD BLOCKED: ${verification.reason}`,
            verification,
          }), {
            status: 409,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        console.log(verification.reason);
      }

      // Clear debounce first
      await env.PRODUCTS_KV.delete('last_rebuild');

      const result = await triggerSiteRebuild(env);
      return new Response(JSON.stringify(result), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Serve cached product images
    // Supports: /image/{slug} (main image) or /image/{slug}/{index} (gallery image)
    // Optional query params: ?size=thumb (300x300), ?w=300 (width), ?format=webp (output format)
    if (url.pathname.startsWith('/image/')) {
      // Check Cloudflare edge cache first — serves without invoking Worker at all on cache hit
      const edgeCache = caches.default;
      const cacheKey = new Request(request.url, { method: 'GET' });
      const edgeCached = await edgeCache.match(cacheKey);
      if (edgeCached) {
        return edgeCached;
      }

      const pathParts = url.pathname.replace('/image/', '').split('/');
      const slug = pathParts[0];
      const imageIndex = pathParts[1] ? parseInt(pathParts[1], 10) : 0;

      // Optional resizing parameters
      const requestedWidth = url.searchParams.get('w');
      const requestedFormat = url.searchParams.get('format');
      const requestedSize = url.searchParams.get('size'); // 'thumb' for 300x300 thumbnails
      // ?v={attachmentId} - content version. Astro appends the WP attachment id so a
      // replaced image gets a new URL; if the KV copy was stored for a different
      // attachment we refetch from WordPress instead of serving stale bytes.
      const requestedVersion = url.searchParams.get('v');

      if (!slug) {
        return new Response('Missing product slug', { status: 400 });
      }

      // Key format: image:{slug} for main (index 0), image:{slug}:{index} for gallery
      // Add :thumb suffix if requesting thumbnail size
      let kvKey = imageIndex === 0 ? `image:${slug}` : `image:${slug}:${imageIndex}`;
      if (requestedSize === 'thumb') {
        kvKey += ':thumb';
      }

      // Get image from KV with metadata
      let { value: base64Image, metadata } = await env.PRODUCTS_KV.getWithMetadata<{
        contentType: string;
        originalUrl: string;
        syncedAt: string;
        imageIndex?: number;
        size?: string;
        attachmentId?: number;
      }>(kvKey);

      // If requesting thumb but not cached, fall back to full size
      if (!base64Image && requestedSize === 'thumb') {
        const fullKey = imageIndex === 0 ? `image:${slug}` : `image:${slug}:${imageIndex}`;
        const fullResult = await env.PRODUCTS_KV.getWithMetadata<{
          contentType: string;
          originalUrl: string;
          syncedAt: string;
          imageIndex?: number;
          size?: string;
          attachmentId?: number;
        }>(fullKey);
        if (fullResult.value) {
          base64Image = fullResult.value;
          metadata = fullResult.metadata;
        }
      }

      // Stale when a version is requested and the KV copy was stored for a different
      // attachment (or predates attachmentId metadata) - treat like a cache miss.
      const kvStale = !!base64Image
        && !!requestedVersion
        && String(metadata?.attachmentId ?? '') !== requestedVersion;

      if (!base64Image || kvStale) {
        // Image not cached (or stale) - fetch from WordPress and proxy directly (no redirect)
        const product = await env.PRODUCTS_KV.get<SyncedProduct>(`product:slug:${slug}`, 'json');
        if (product && product.images && product.images[imageIndex]) {
          const originalUrl = product.images[imageIndex].src;
          const currentAttachmentId = product.images[imageIndex].id;
          if (originalUrl) {
            // If resizing requested, use Cloudflare cdn-cgi Image Resizing
            if (requestedWidth || requestedFormat) {
              const options: string[] = ['fit=contain', 'quality=85'];
              if (requestedWidth) {
                options.push(`width=${requestedWidth}`);
              }
              if (requestedFormat === 'webp') {
                options.push('format=webp');
              }
              try {
                const originalUrlObj = new URL(originalUrl);
                const cdnCgiUrl = `${originalUrlObj.origin}/cdn-cgi/image/${options.join(',')}${originalUrlObj.pathname}`;
                const resizedResponse = await fetch(cdnCgiUrl);
                if (resizedResponse.ok) {
                  const headers = new Headers(resizedResponse.headers);
                  headers.set('Cache-Control', 'public, max-age=86400');
                  headers.set('Access-Control-Allow-Origin', '*');
                  return new Response(resizedResponse.body, {
                    status: 200,
                    headers
                  });
                }
              } catch (e) {
                // Fall through to direct proxy below
              }
            }

            // Proxy image directly: try WebP of sized variants first, then original
            // This avoids a 302 redirect to a raw WordPress PNG and serves WebP where possible
            // For thumbnail requests, try smaller WordPress crops first
            const sizeVariants = requestedSize === 'thumb'
              ? ['-100x100', '-150x150', '-83x83', '-300x300', '']
              : ['-361x361', '-300x300', ''];
            for (const size of sizeVariants) {
              const sizedUrl = size
                ? originalUrl.replace(/(\.[^.]+)$/, `${size}$1`)
                : originalUrl;
              const webpUrl = /\.(png|jpe?g)$/i.test(sizedUrl) ? sizedUrl + '.webp' : sizedUrl;

              // Try WebP first
              try {
                const res = await fetch(webpUrl, { headers: { 'User-Agent': 'Hercules-Product-Sync/1.0' } });
                if (res.ok) {
                  const imageBuffer = await res.arrayBuffer();
                  ctx.waitUntil(cacheImageInKV(env.PRODUCTS_KV, imageBuffer, 'image/webp', originalUrl, kvKey, imageIndex, requestedSize || 'full', currentAttachmentId));
                  const proxyWebpResponse = new Response(imageBuffer, {
                    headers: {
                      'Content-Type': 'image/webp',
                      'Cache-Control': 'public, max-age=86400',
                      'Access-Control-Allow-Origin': '*',
                    },
                  });
                  ctx.waitUntil(edgeCache.put(cacheKey, proxyWebpResponse.clone()));
                  return proxyWebpResponse;
                }
              } catch {}

              // Fall back to original format for this size variant
              try {
                const res = await fetch(sizedUrl, { headers: { 'User-Agent': 'Hercules-Product-Sync/1.0' } });
                if (res.ok) {
                  const imageBuffer = await res.arrayBuffer();
                  const contentType = res.headers.get('content-type') || 'image/png';
                  ctx.waitUntil(cacheImageInKV(env.PRODUCTS_KV, imageBuffer, contentType, originalUrl, kvKey, imageIndex, requestedSize || 'full', currentAttachmentId));
                  const proxyFallbackResponse = new Response(imageBuffer, {
                    headers: {
                      'Content-Type': contentType,
                      'Cache-Control': 'public, max-age=86400',
                      'Access-Control-Allow-Origin': '*',
                    },
                  });
                  ctx.waitUntil(edgeCache.put(cacheKey, proxyFallbackResponse.clone()));
                  return proxyFallbackResponse;
                }
              } catch {}
            }
          }
        }
        // Stale KV copy but the WordPress refetch failed: serve the stale bytes
        // below rather than breaking the page with a 404.
        if (!base64Image) {
          return new Response('Image not found', { status: 404 });
        }
      }

      // If resizing requested, use Cloudflare Image Resizing via cdn-cgi URL
      // This works on any Cloudflare-proxied domain (cf.image requires zone with Image Resizing)
      if (requestedWidth || requestedFormat) {
        let originalUrl = metadata?.originalUrl;

        // Fallback: get originalUrl from product data if not in metadata
        if (!originalUrl) {
          const product = await env.PRODUCTS_KV.get<SyncedProduct>(`product:slug:${slug}`, 'json');
          if (product && product.images && product.images[imageIndex]) {
            originalUrl = product.images[imageIndex].src;
          }
        }

        if (originalUrl) {
          // Build cdn-cgi image URL options
          const options: string[] = ['fit=contain', 'quality=85'];
          if (requestedWidth) {
            options.push(`width=${requestedWidth}`);
          }
          if (requestedFormat === 'webp') {
            options.push('format=webp');
          }

          // Extract path from original URL (e.g., /wp-content/uploads/...)
          // URL format: https://staging.hercules-merchandise.de/cdn-cgi/image/options/path
          try {
            const originalUrlObj = new URL(originalUrl);
            const cdnCgiUrl = `${originalUrlObj.origin}/cdn-cgi/image/${options.join(',')}${originalUrlObj.pathname}`;

            const resizedResponse = await fetch(cdnCgiUrl);
            if (resizedResponse.ok) {
              const headers = new Headers(resizedResponse.headers);
              headers.set('Cache-Control', 'public, max-age=86400');
              headers.set('Access-Control-Allow-Origin', '*');
              return new Response(resizedResponse.body, {
                status: 200,
                headers
              });
            }
          } catch (e) {
            // Fall through to serve original if resizing fails
            console.error('Cloudflare cdn-cgi Image Resizing failed:', e);
          }
        }
      }

      // Decode base64 to binary (original image)
      const binaryString = atob(base64Image);
      const bytes = new Uint8Array(binaryString.length);
      for (let i = 0; i < binaryString.length; i++) {
        bytes[i] = binaryString.charCodeAt(i);
      }

      // Return image with caching headers; also populate Cloudflare edge cache.
      // A stale copy served here (WordPress refetch failed) must stay revalidatable:
      // short TTL and no edge-cache write, so the fresh bytes can take over on retry.
      const kvResponse = new Response(bytes, {
        headers: {
          'Content-Type': metadata?.contentType || 'image/png',
          'Cache-Control': kvStale ? 'public, max-age=300' : 'public, max-age=86400',
          'Access-Control-Allow-Origin': '*',
        },
      });
      if (!kvStale) {
        ctx.waitUntil(edgeCache.put(cacheKey, kvResponse.clone()));
      }
      return kvResponse;
    }

    // Serve cached category images
    if (url.pathname.startsWith('/category-image/')) {
      const slug = url.pathname.replace('/category-image/', '');

      if (!slug) {
        return new Response('Missing category slug', { status: 400 });
      }

      // Get image from KV with metadata (category images are stored with 'category:' prefix)
      const { value: base64Image, metadata } = await env.PRODUCTS_KV.getWithMetadata<{
        contentType: string;
        originalUrl: string;
        syncedAt: string;
      }>(`image:category:${slug}`);

      if (!base64Image) {
        // Image not cached - return 404
        return new Response('Category image not found', { status: 404 });
      }

      // Decode base64 to binary
      const binaryString = atob(base64Image);
      const bytes = new Uint8Array(binaryString.length);
      for (let i = 0; i < binaryString.length; i++) {
        bytes[i] = binaryString.charCodeAt(i);
      }

      // Return image with caching headers
      return new Response(bytes, {
        headers: {
          'Content-Type': metadata?.contentType || 'image/png',
          'Cache-Control': 'public, max-age=86400', // Cache for 24 hours (images can change on product update)
          'Access-Control-Allow-Origin': '*',
        },
      });
    }

    // Search products - enhanced with full product data
    if (url.pathname === '/search') {
      const query = url.searchParams.get('q')?.toLowerCase();
      const limit = parseInt(url.searchParams.get('limit') || '10', 10);

      if (!query || query.length < 2) {
        return new Response(JSON.stringify({ success: true, data: [] }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      const indexStr = await env.PRODUCTS_KV.get('product:index');
      if (!indexStr) {
        return new Response(JSON.stringify({ success: true, data: [] }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      const index = JSON.parse(indexStr);

      // Exclude missive-only from website search (CRM passes include_missive=true)
      const includeMissive = url.searchParams.get('include_missive') === 'true';

      // Score-based search: prioritize name matches over category matches
      // Also filter out test products and products without slugs
      const scoredProducts = index
        .filter((p: any) => {
          // Filter out test products and products without slugs
          if (!p.slug || p.slug === '') return false;
          if (p.name.toLowerCase().includes('(copy)') || p.name.toLowerCase() === 'test') return false;
          // Exclude missive-only from website search (CRM passes include_missive=true)
          if (!includeMissive && p.missive_only) return false;
          return true;
        })
        .map((p: any) => {
          let score = 0;
          const nameLower = p.name.toLowerCase();
          const slugLower = p.slug.toLowerCase();

          // Exact name match (highest priority)
          if (nameLower === query) score += 100;
          // Name starts with query
          else if (nameLower.startsWith(query)) score += 50;
          // Name contains query word (not just substring)
          else if (nameLower.includes(query)) score += 30;

          // Slug match (secondary)
          if (slugLower.includes(query)) score += 20;

          // Category match (lowest priority - only if query is the main category name)
          // Only count as category match if query is at least 4 chars (avoid partial matches)
          if (query.length >= 4 && p.categories?.some((cat: string) => cat.toLowerCase().includes(query))) {
            score += 5;
          }

          return { ...p, score };
        })
        .filter((p: any) => p.score > 0)
        .sort((a: any, b: any) => b.score - a.score)
        .slice(0, limit);

      const matchingProducts = scoredProducts;

      // Fetch full product data for each match
      const results = await Promise.all(
        matchingProducts.map(async (p: any) => {
          const productStr = await env.PRODUCTS_KV.get(`product:${p.id}`);
          if (!productStr) return null;

          const product = JSON.parse(productStr);

          // Calculate min/max price from conditional_prices
          let minPrice: number | null = null;
          let maxPrice: number | null = null;

          if (product.variations?.length > 0) {
            for (const variation of product.variations) {
              if (variation.conditional_prices?.length > 0) {
                for (const cp of variation.conditional_prices) {
                  const price = typeof cp.price === 'string' ? parseFloat(cp.price) : cp.price;
                  if (minPrice === null || price < minPrice) minPrice = price;
                  if (maxPrice === null || price > maxPrice) maxPrice = price;
                }
              }
            }
          }

          // Format price display
          let priceDisplay = '';
          if (minPrice !== null && maxPrice !== null) {
            if (minPrice === maxPrice) {
              priceDisplay = `€${minPrice.toFixed(2)}`;
            } else {
              priceDisplay = `€${minPrice.toFixed(2)} – €${maxPrice.toFixed(2)}`;
            }
          } else if (product.price) {
            priceDisplay = `€${parseFloat(product.price).toFixed(2)}`;
          }

          // Get thumbnail - use local cached image URL (versioned by attachment id)
          const thumbnail = product.slug
            ? `${WORKER_URL}/image/${product.slug}${product.images?.[0]?.id ? `?v=${product.images[0].id}` : ''}`
            : '';

          return {
            id: product.id,
            title: product.name,
            slug: product.slug,
            url: `/produkte/${product.slug}`,
            price: priceDisplay,
            minPrice,
            maxPrice,
            thumbnail,
            categories: product.categories?.map((c: any) => c.name) || [],
          };
        })
      );

      // Filter out nulls
      const validResults = results.filter(Boolean);

      return new Response(JSON.stringify({ success: true, data: validResults }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // ============================================
    // CLIENT LOGOS — Webhook, metadata, and image serving
    // ============================================

    // Webhook: WordPress notifies us when logos are updated
    if (url.pathname === '/webhook/logos-update' && request.method === 'POST') {
      try {
        const signature = request.headers.get('X-WC-Webhook-Signature') || '';
        const payload = await request.text();

        const isValid = await verifyWebhookSignature(payload, signature, env.WEBHOOK_SECRET);
        if (!isValid) {
          console.log('Invalid logos webhook signature');
          return new Response('Invalid signature', { status: 401 });
        }

        console.log('Logos webhook received — syncing from WordPress');

        // Sync logos first, THEN trigger rebuild so KV has fresh data before build fetches it
        ctx.waitUntil(
          syncClientLogos(env)
            .then(result => {
              console.log(`Client logos sync complete: ${result.count} logos`);
              return triggerSiteRebuild(env);
            })
            .then(result => console.log(`Logos rebuild result: ${result.reason}`))
            .catch(error => console.error('Client logos sync/rebuild error:', error))
        );

        return new Response(JSON.stringify({ success: true, action: 'logos_sync' }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      } catch (error) {
        console.error('Logos webhook error:', error);
        return new Response(JSON.stringify({ error: String(error) }), {
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    // GET /client-logos — return logo metadata from KV
    if (url.pathname === '/client-logos' && request.method === 'GET') {
      const data = await env.PRODUCTS_KV.get('CLIENT_LOGOS');
      if (!data) {
        return new Response(JSON.stringify([]), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
      return new Response(data, {
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json',
          'Cache-Control': 'public, max-age=300, stale-while-revalidate=3600',
        },
      });
    }

    // GET /client-logo-image/{slug} — serve logo image from R2
    if (url.pathname.startsWith('/client-logo-image/') && request.method === 'GET') {
      const slug = url.pathname.replace('/client-logo-image/', '').replace(/\/$/, '');
      if (!slug) {
        return new Response('Missing slug', { status: 400 });
      }

      if (!env.CLIENT_LOGOS_BUCKET) {
        return new Response('R2 bucket not configured', { status: 503 });
      }

      // Check edge cache first
      const cache = caches.default;
      const cacheKey = new Request(url.toString(), { method: 'GET' });
      const cachedResponse = await cache.match(cacheKey);
      if (cachedResponse) {
        return cachedResponse;
      }

      const r2Key = `logos/${slug}.webp`;
      const object = await env.CLIENT_LOGOS_BUCKET.get(r2Key);

      if (!object) {
        // Try original format
        const r2KeyPng = `logos/${slug}.png`;
        const objectPng = await env.CLIENT_LOGOS_BUCKET.get(r2KeyPng);
        if (!objectPng) {
          return new Response('Logo not found', { status: 404 });
        }

        const response = new Response(objectPng.body, {
          headers: {
            ...corsHeaders,
            'Content-Type': 'image/png',
            'Cache-Control': 'public, max-age=604800',
          },
        });
        ctx.waitUntil(cache.put(cacheKey, response.clone()));
        return response;
      }

      const response = new Response(object.body, {
        headers: {
          ...corsHeaders,
          'Content-Type': 'image/webp',
          'Cache-Control': 'public, max-age=604800',
        },
      });
      ctx.waitUntil(cache.put(cacheKey, response.clone()));
      return response;
    }

    // Manual trigger: POST /sync-logos (same auth as /sync)
    if (url.pathname === '/sync-logos' && request.method === 'POST') {
      const authHeader = request.headers.get('Authorization') || '';
      const token = authHeader.replace('Bearer ', '');
      if (!token || token !== env.WEBHOOK_SECRET) {
        return new Response('Unauthorized', { status: 401 });
      }

      try {
        const result = await syncClientLogos(env);
        return new Response(JSON.stringify(result), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      } catch (error) {
        return new Response(JSON.stringify({ error: String(error) }), {
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    return new Response('Not Found', { status: 404 });
  },

  // Scheduled (cron) handler - runs multiple batches
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    // Only the explicitly listed cron may run the full delta sync. Every other
    // cron — currently just the every-minute rebuild flush — takes this branch,
    // so adding a frequent trigger can never start an uncontrolled full sync.
    if (!FULL_SYNC_CRONS.includes(event.cron)) {
      const result = await flushDeferredRebuild(env);
      if (result.flushed) {
        console.log(`[rebuild-flush] ${result.reason}`);
      }
      return;
    }

    // Read last successful sync timestamp for delta filtering
    const lastSyncAt = await env.PRODUCTS_KV.get('last_delta_sync');
    const syncStartedAt = new Date().toISOString();
    console.log(`Starting delta sync (modified after: ${lastSyncAt ?? 'never — full sync'})...`);

    // Sync categories first (smaller, no batching needed)
    console.log('Syncing categories...');
    const categoryResult = await syncAllCategories(env);
    console.log(`Categories synced: ${categoryResult.synced}, errors: ${categoryResult.errors.length}`);

    // Sync blog posts (smaller, no batching needed)
    console.log('Syncing blog posts...');
    const postResult = await syncAllPosts(env);
    console.log(`Posts synced: ${postResult.synced}, errors: ${postResult.errors.length}`);

    // Fetch products ONCE (delta or full), then pass pre-fetched list to avoid re-fetching per batch
    console.log('Syncing products...');
    const client = new WooCommerceClient(env.WC_STORE_URL, env.WC_CONSUMER_KEY, env.WC_CONSUMER_SECRET);
    console.log(lastSyncAt ? `Fetching products modified after ${lastSyncAt}...` : 'Fetching all products (first run)...');
    const allProducts = await client.fetchAllProducts(lastSyncAt ?? undefined);
    console.log(`Found ${allProducts.length} products to sync`);

    let offset = 0;
    let hasMore = true;
    let totalSynced = 0;
    let consecutiveEmpty = 0;

    while (hasMore) {
      const result = await syncAllProducts(env, offset, false, false, allProducts, lastSyncAt ?? undefined);
      totalSynced += result.synced;
      hasMore = result.hasMore;
      offset = result.nextOffset;

      if (result.errors.length > 0) {
        console.log(`Batch had ${result.errors.length} errors`);
      }

      // Stall protection: stop if 3 consecutive batches produce nothing
      if (result.synced === 0) {
        consecutiveEmpty++;
        if (consecutiveEmpty >= 3) {
          console.log('Stopping sync: 3 consecutive batches with 0 products synced');
          hasMore = false;
        }
      } else {
        consecutiveEmpty = 0;
      }
    }

    console.log(`Delta sync complete. Products: ${totalSynced}, Categories: ${categoryResult.synced}, Posts: ${postResult.synced}`);

    // Store the timestamp we started the sync at (not 'now' at end, to avoid missing products
    // that were modified while the sync was running)
    await env.PRODUCTS_KV.put('last_delta_sync', syncStartedAt);

    // Trigger site rebuild after sync (force rebuild, ignore debounce for scheduled sync)
    if (totalSynced > 0 || categoryResult.synced > 0 || postResult.synced > 0) {
      // Verify product counts before rebuilding
      const verification = await verifyProductCounts(env);
      if (!verification.ok) {
        console.log(`REBUILD BLOCKED: ${verification.reason}`);
      } else {
        console.log(verification.reason);
        // Clear the debounce timestamp to force a rebuild after scheduled sync
        await env.PRODUCTS_KV.delete('last_rebuild');
        const rebuildResult = await triggerSiteRebuild(env);
        console.log(`Site rebuild: ${rebuildResult.reason}`);
      }
    } else {
      // Even if nothing changed, retry any pending rebuilds from failed webhook attempts
      const pending = await env.PRODUCTS_KV.get('rebuild_pending');
      if (pending) {
        console.log('Retrying pending rebuild from failed webhook attempt');
        const verification = await verifyProductCounts(env);
        if (!verification.ok) {
          console.log(`REBUILD BLOCKED (retry): ${verification.reason}`);
        } else {
          console.log(verification.reason);
          await env.PRODUCTS_KV.delete('last_rebuild');
          const retryResult = await triggerSiteRebuild(env);
          console.log(`Retry rebuild: ${retryResult.reason}`);
        }
      }
    }
  },
};
