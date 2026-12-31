import assert from 'node:assert/strict'
import { test } from 'node:test'
import { firefox, chromium } from 'playwright-core'

// Use the Compose Dex identities. No diagrams are saved or removed.
for (const engine of [firefox, chromium]) {
  test(engine.name() + ' opens a blank draw.io diagram twice', async () => {
    const browser = await engine.launch()
    try {
      const page = await browser.newPage()
      const errors = []
      page.on('pageerror', (err) => errors.push(err.message))
      page.on('dialog', (dialog) => dialog.accept())
      await page.goto('http://127.0.0.1:5173/')
      await page.getByRole('link', { name: /Sign in/ }).click()
      await page.locator('input[name=login]').fill('bob@example.test')
      await page.locator('input[name=password]').fill('multigram')
      await page.locator('button[type=submit]').first().click()
      const button = (name) => page.getByRole('button', { name, exact: true })
      for (let i = 0; i < 2; i++) {
        await button('New diagram').click()
        await page.locator('dialog').getByText('draw.io', { exact: true }).click()
        await page.locator('iframe').waitFor()
        await page.getByRole('status').waitFor({ state: 'hidden', timeout: 30000 })
        const frame = page.frames().find((frame) => frame.url().includes('/drawio/'))
        assert.ok(frame, 'Expected the bundled editor')
        assert.equal(await frame.evaluate(() => self.origin), 'null')
        await frame.locator('.geDiagramContainer').first().waitFor({ state: 'visible' })
        await button('Back to library').click()
      }
      assert.deepEqual(errors, [])
    } finally {
      await browser.close()
    }
  })
}
