import { test, expect } from '@playwright/test'

const product = {
  _id: '64b000000000000000000001', slug: 'e2e-cotton-panjabi', name: 'E2E Cotton Panjabi',
  price: 1250, stock: 8, sizes: ['M', 'L'], colors: ['Black'], images: [],
  category: { _id: '64b000000000000000000002', name: 'Panjabi', slug: 'panjabi' },
  variantStocks: [{ size: 'M', color: 'Black', stock: 8 }], tags: ['New'], rating: 0, reviewCount: 0
}

test.beforeEach(async ({ page }) => {
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url())
    if (url.pathname.endsWith('/products/facets')) return route.fulfill({ json: { sizes: [{ value: 'M', count: 1 }], colors: [{ value: 'Black', count: 1 }], minPrice: 1250, maxPrice: 1250 } })
    if (url.pathname.endsWith('/products/e2e-cotton-panjabi')) return route.fulfill({ json: product })
    if (url.pathname.endsWith('/products')) return route.fulfill({ json: { items: [product], total: 1, pages: 1, page: 1 } })
    if (url.pathname.endsWith('/categories')) return route.fulfill({ json: [{ _id: '64b000000000000000000002', name: 'Panjabi', slug: 'panjabi', isActive: true }] })
    if (url.pathname.endsWith('/storefront')) return route.fulfill({ json: { categories: [], homepageBanners: [], shopBanners: [], insideDhakaDeliveryCharge: 100, outsideDhakaDeliveryCharge: 130, freeShippingThreshold: 3000 } })
    return route.fulfill({ status: 404, json: { message: 'Not found in isolated browser test' } })
  })
})

test('shop renders API-backed catalogue product and BDT price', async ({ page }) => {
  await page.goto('/shop')
  await expect(page.getByRole('heading', { name: 'SHOP ALL' })).toBeVisible()
  const productCard = page.getByTestId('product-card').filter({ hasText: 'E2E Cotton Panjabi' }).first()
  await expect(productCard.getByRole('link', { name: 'E2E Cotton Panjabi' })).toBeVisible()
  await expect(productCard.locator('.product-bottom b')).toHaveText('৳1,250')
  await expect(productCard.getByRole('button', { name: 'কার্টে যোগ করুন' })).toBeVisible()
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
  await expect(page.getByTestId('product-card').filter({ hasText: 'E2E Cotton Panjabi' }).first()).toBeVisible()
})

test('customer can add a catalogue item to the cart and change quantity', async ({ page }) => {
  await page.goto('/shop')
  const productCard = page.getByTestId('product-card').filter({ hasText: 'E2E Cotton Panjabi' }).first()
  await productCard.getByRole('button', { name: 'কার্টে যোগ করুন' }).click()
  await page.goto('/cart')

  const cartItem = page.locator('.cart-item').filter({ hasText: 'E2E Cotton Panjabi' })
  await expect(cartItem).toBeVisible()
  await expect(cartItem.locator('.cart-qty-control span')).toHaveText('1')
  await cartItem.getByRole('button', { name: 'পরিমাণ বাড়ান' }).click()
  await expect(cartItem.locator('.cart-qty-control span')).toHaveText('2')
  await expect(cartItem.locator('.cart-line-total')).toHaveText('৳2,500')
})

test('customer can choose a product variant and add it from product details', async ({ page }) => {
  await page.goto('/product/e2e-cotton-panjabi')
  await expect(page.getByRole('heading', { name: 'E2E Cotton Panjabi' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'M', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('button', { name: 'ব্ল্যাক', exact: false })).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: 'কার্টে যোগ করুন', exact: true }).click()
  await page.goto('/cart')
  await expect(page.locator('.cart-item').filter({ hasText: 'E2E Cotton Panjabi' })).toContainText('সাইজ: M')
})

test('Bangladesh checkout validates mobile and delivery address before payment step', async ({ page }) => {
  await page.goto('/shop')
  const productCard = page.getByTestId('product-card').filter({ hasText: 'E2E Cotton Panjabi' }).first()
  await productCard.getByRole('button', { name: 'কার্টে যোগ করুন' }).click()
  await page.goto('/checkout')

  await page.getByLabel('আপনার পুরো নাম *').fill('Rahim Uddin')
  const phone = page.getByLabel('মোবাইল নম্বর *')
  await phone.fill('01234567890')
  await page.getByLabel('বিভাগ *').selectOption('Dhaka')
  await page.getByLabel('জেলা *').fill('Dhaka')
  await page.getByLabel('উপজেলা / থানা *').fill('Dhanmondi')
  await page.getByLabel('বিস্তারিত ঠিকানা *').fill('House 12, Road 5, Dhanmondi, Dhaka')

  await page.getByRole('button', { name: 'পেমেন্টে যান' }).click()
  await expect.poll(() => phone.evaluate(element => element.validity.patternMismatch)).toBe(true)
  await expect(page.getByRole('heading', { name: 'ডেলিভারি ঠিকানা' })).toBeVisible()

  await phone.fill('01712345678')
  await page.getByRole('button', { name: 'পেমেন্টে যান' }).click()
  await expect(page.getByRole('heading', { name: 'পেমেন্ট ও কুপন' })).toBeVisible()
  await expect(page.getByRole('complementary').getByText('৳100', { exact: true })).toBeVisible()
})
