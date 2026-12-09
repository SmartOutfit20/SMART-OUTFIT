import { test, expect } from '@playwright/test'

const product = {
  _id: 'e2e-product-001', slug: 'e2e-cotton-panjabi', name: 'E2E Cotton Panjabi',
  price: 1250, stock: 8, sizes: ['M', 'L'], colors: ['Black'], images: [],
  category: { _id: 'e2e-category-001', name: 'Panjabi', slug: 'panjabi' },
  variantStocks: [{ size: 'M', color: 'Black', stock: 8 }], tags: ['New'], rating: 0, reviewCount: 0
}

test.beforeEach(async ({ page }) => {
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url())
    if (url.pathname.endsWith('/products/facets')) return route.fulfill({ json: { sizes: [{ value: 'M', count: 1 }], colors: [{ value: 'Black', count: 1 }], minPrice: 1250, maxPrice: 1250 } })
    if (url.pathname.endsWith('/products')) return route.fulfill({ json: { items: [product], total: 1, pages: 1, page: 1 } })
    if (url.pathname.endsWith('/categories')) return route.fulfill({ json: [{ _id: 'e2e-category-001', name: 'Panjabi', slug: 'panjabi', isActive: true }] })
    if (url.pathname.endsWith('/storefront')) return route.fulfill({ json: { categories: [], homepageBanners: [], shopBanners: [] } })
    return route.fulfill({ status: 404, json: { message: 'Not found in isolated browser test' } })
  })
})

test('shop renders API-backed catalogue product and BDT price', async ({ page }) => {
  await page.goto('/shop')
  await expect(page.getByRole('heading', { name: 'SHOP ALL' })).toBeVisible()
  const productLink = page.locator('a.product-name').filter({ hasText: 'E2E Cotton Panjabi' }).first()
  await expect(productLink).toBeVisible()
  await expect(productLink.locator('xpath=..').locator('..').locator('.product-bottom b')).toHaveText('৳1,250')
  await expect(page.getByRole('button', { name: 'কার্টে যোগ করুন' }).first()).toBeVisible()
})

test('category filter requests the selected API category', async ({ page }) => {
  let requestedCategory = null
  await page.route('**/api/products?**', async route => {
    requestedCategory = new URL(route.request().url()).searchParams.get('category')
    await route.fulfill({ json: { items: [product], total: 1, pages: 1, page: 1 } })
  })
  await page.goto('/shop')
  await page.getByRole('button', { name: 'Panjabi', exact: true }).click()
  await expect.poll(() => requestedCategory).toBe('panjabi')
  await expect(page.locator('a.product-name').filter({ hasText: 'E2E Cotton Panjabi' }).first()).toBeVisible()
})
