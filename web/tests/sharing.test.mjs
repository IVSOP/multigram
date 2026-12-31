import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { chromium, firefox } from 'playwright-core'

const origin = 'http://127.0.0.1:5173'
const shareOrigin = 'http://127.0.0.1:8081'

test('the public proxy only forwards share requests', async () => {
  const key = 'a'.repeat(64)
  for (const [method, path] of [
    ['GET', '/'],
    ['GET', '/healthz'],
    ['GET', '/auth/login'],
    ['GET', '/api/library'],
    ['GET', '/drawio/editor'],
    ['GET', '/api/unlock'],
    ['GET', '/share/invalid'],
    ['POST', '/api/diagrams'],
    ['POST', '/api/blueprints'],
    ['POST', '/api/links'],
    ['POST', '/api/share/' + key],
    ['DELETE', '/api/links/' + randomUUID()],
  ]) {
    const response = await fetch(shareOrigin + path, {
      method,
      redirect: 'manual',
      headers: { Origin: shareOrigin },
    })
    assert.equal(response.status, 404, method + ' ' + path)
  }
})

const button = (page, name) => page.getByRole('button', { name, exact: true })

// Use the local Dex account and a new diagram for each test. Never share library content.
for (const engine of [firefox, chromium]) {
  test(engine.name() + ' creates, unlocks and revokes a view-only link', async () => {
    const browser = await engine.launch()
    const owner = await browser.newPage({ timezoneId: 'Europe/Lisbon' })
    const guest = await browser.newPage({ viewport: { width: 375, height: 812 } })
    const title = 'Sharing test ' + randomUUID()
    const password = randomUUID()
    const note = 'For the review team'
    let saved
    try {
      await owner.goto(origin)
      await owner.getByRole('link', { name: /Sign in/ }).click()
      await owner.locator('input[name=login]').fill('bob@example.test')
      await owner.locator('input[name=password]').fill('multigram')
      await owner.locator('button[type=submit]').first().click()
      await button(owner, 'New diagram').click()
      await owner.locator('dialog').getByText('Mermaid', { exact: true }).click()
      await owner.getByLabel('Diagram title').fill(title)
      await owner.getByAltText('Diagram preview').waitFor()
      const save = owner.waitForResponse(origin + '/api/diagrams')
      await button(owner, 'Save').click()
      saved = await (await save).json()
      assert.equal(saved.title, title)
      await owner.getByText('Saved', { exact: true }).waitFor()
      await button(owner, 'Back to library').click()
      await button(owner, 'Share ' + title).click()
      await owner.clock.setFixedTime(new Date('2096-02-29T12:34:56Z'))
      const date = owner.locator('#share-expires')
      assert.equal(await date.inputValue(), '')
      for (const [label, expected] of [
        ['1 day', '2096-03-01T12:34'],
        ['7 days', '2096-03-07T12:34'],
        ['30 days', '2096-03-30T12:34'],
        ['3 months', '2096-05-29T12:34'],
        ['1 year', '2097-02-28T12:34'],
        ['Never', ''],
      ]) {
        await button(owner, label).click()
        assert.equal(await date.inputValue(), expected)
      }
      await date.press('0')
      await date.press('4')
      assert.equal(await date.evaluate((input) => input.validity.badInput), true)
      await button(owner, 'Never').click()
      assert.equal(await date.evaluate((input) => input.validity.valid), true)
      await date.fill('2096-03-25T01:30')
      await button(owner, 'Create link').click()
      await owner
        .getByText('That time does not exist in your time zone. Choose another time.')
        .waitFor()
      await date.fill('2096-05-31T14:30')
      await owner.locator('#share-password').fill(password)
      await owner.locator('#share-description').fill(note)
      const create = owner.waitForResponse(origin + '/api/links')
      await button(owner, 'Create link').click()
      const { link } = await (await create).json()
      assert.equal(link.expires, Date.parse('2096-05-31T13:30Z') / 1000)
      assert.equal(link.protected, true)
      const url = new URL(await owner.getByLabel('Share URL').inputValue())
      assert.equal(url.origin, shareOrigin)
      // Even the owner's signed-in browser must use the private origin for these.
      for (const path of ['/api/diagrams/', '/api/preview/']) {
        assert.equal((await owner.request.get(shareOrigin + path + saved.id)).status(), 404)
      }
      const preview = url.origin + '/api' + url.pathname + '/' + saved.id
      assert.equal((await guest.request.get(preview)).status(), 401)
      await guest.goto(url.href)
      const field = guest.getByLabel('Password', { exact: true })
      await field.waitFor()
      assert.equal(await guest.getByText(note).count(), 0)
      await field.fill('wrong')
      await button(guest, 'View link').click()
      await guest.getByRole('alert').waitFor()
      await field.fill(password)
      await field.press('Enter')
      await guest.getByText(note).waitFor()
      await guest.getByAltText(title).evaluate((image) => image.decode())
      await guest.reload()
      await field.waitFor()
      owner.once('dialog', (dialog) => dialog.accept())
      await button(owner, 'Revoke').click()
      await button(owner, 'Create link').waitFor()
      await field.fill(password)
      await field.press('Enter')
      await guest.getByText('This link is invalid, expired or revoked.').waitFor()
      assert.equal((await guest.request.get(preview)).status(), 404)
    } finally {
      try {
        if (saved?.title === title) {
          const result = await owner.request.delete(
            origin + '/api/items/' + saved.id + '/' + saved.revision,
            { headers: { Origin: origin } },
          )
          assert.equal(result.status(), 204)
        }
      } finally {
        await browser.close()
      }
    }
  })
}
