import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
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
    ['GET', '/editor/drawio/editor'],
    ['GET', '/library/'],
    ['GET', '/share.html'],
    ['POST', '/api/share/' + key + '/' + randomUUID()],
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

async function login(owner) {
  await owner.goto(origin)
  await owner.getByRole('link', { name: /Sign in/ }).click()
  await owner.locator('input[name=login]').fill('bob@example.test')
  await owner.locator('input[name=password]').fill('multigram')
  await owner.locator('button[type=submit]').first().click()
  await button(owner, 'New diagram').waitFor()
}

async function download(page, filename, trigger) {
  const result = page.waitForEvent('download')
  await trigger()
  const file = await result
  assert.equal(file.suggestedFilename(), filename)
  return readFile(await file.path(), 'utf8')
}

function trackWrites(page) {
  const writes = []
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (request.method() !== 'GET' && url.pathname !== '/api/unlock') {
      writes.push(request.method() + ' ' + url.origin)
    }
  })
  return writes
}

async function remove(owner, item) {
  const result = await owner.request.delete(
    origin + '/api/items/' + item.id + '/' + item.revision,
    {
      headers: { Origin: origin },
    },
  )
  assert.equal(result.status(), 204)
}

// Use the local Dex account and new diagrams for each test. Never share library content.
for (const engine of [firefox, chromium]) {
  test(engine.name() + ' edits a protected Mermaid copy and revokes the link', async () => {
    const browser = await engine.launch()
    const owner = await browser.newPage({ timezoneId: 'Europe/Lisbon' })
    const guest = await browser.newPage({ viewport: { width: 375, height: 812 } })
    const title = 'Sharing test ' + randomUUID()
    const password = randomUUID()
    const note = 'For the review team'
    let saved
    try {
      await login(owner)
      await button(owner, 'New diagram').click()
      await owner.locator('dialog').getByText('Mermaid', { exact: true }).click()
      await owner.getByLabel('Diagram title').fill(title)
      await owner.getByAltText('Diagram preview').waitFor()
      const original = await owner.getByLabel('Mermaid source').inputValue()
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
      assert.equal(link.includeSource, true)
      const url = new URL(await owner.getByLabel('Share URL').inputValue())
      assert.equal(url.origin, shareOrigin)
      // Even the owner's signed-in browser must use the private origin for these.
      for (const path of ['/api/diagrams/', '/api/preview/']) {
        assert.equal((await owner.request.get(shareOrigin + path + saved.id)).status(), 404)
      }
      const source = url.origin + '/api' + url.pathname + '/' + saved.id
      assert.equal((await guest.request.get(source)).status(), 401)
      const writes = trackWrites(guest)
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
      const code = guest.getByLabel('Mermaid source')
      assert.equal(await code.inputValue(), original)
      assert.equal(await button(guest, 'Save').count(), 0)
      const edit = 'flowchart LR\nA-->B[Local edit]'
      await code.fill(edit)
      assert.equal(await download(guest, title + '.mmd', () => code.press('Control+s')), edit)
      // Recipients can also download an unfinished draft with a syntax error.
      await code.fill('flowchart LR\nA-->[')
      assert.equal(
        await download(guest, title + '.mmd', () => button(guest, 'Download copy').click()),
        await code.inputValue(),
      )
      assert.deepEqual(writes, [])
      const current = await (await owner.request.get(origin + '/api/diagrams/' + saved.id)).json()
      assert.equal(current.source, original)
      assert.equal(current.diagram.revision, saved.revision)
      await guest.reload()
      await field.waitFor()
      owner.once('dialog', (dialog) => dialog.accept())
      await button(owner, 'Revoke').click()
      await button(owner, 'Create link').waitFor()
      await field.fill(password)
      await field.press('Enter')
      await guest.getByText('This link is invalid, expired or revoked.').waitFor()
      assert.equal((await guest.request.get(source)).status(), 404)
    } finally {
      try {
        if (saved?.title === title) await remove(owner, saved)
      } finally {
        await browser.close()
      }
    }
  })
  test(engine.name() + ' keeps the signed-in owner’s blueprint edits local', async () => {
    const browser = await engine.launch()
    const context = await browser.newContext()
    const owner = await context.newPage()
    const page = await context.newPage()
    const items = []
    const writes = trackWrites(page)
    async function create(path, data) {
      const result = await owner.request.post(origin + '/api/' + path, {
        data,
        headers: { Origin: origin },
      })
      assert.equal(result.status(), 200)
      return result.json()
    }
    try {
      await login(owner)
      const title = 'Blueprint test ' + randomUUID()
      const preview = await owner.evaluate(
        () => document.createElement('canvas').toDataURL().split(',')[1],
      )
      const xml =
        '<mxfile>' +
        ['One', 'Two']
          .map(
            (name) =>
              '<diagram id="' +
              name +
              '" name="' +
              name +
              '"><mxGraphModel><root>' +
              '<mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="box" value="' +
              name +
              '" vertex="1" parent="1"><mxGeometry x="120" y="80" width="100" height="50" as="geometry"/></mxCell>' +
              '</root></mxGraphModel></diagram>',
          )
          .join('') +
        '</mxfile>'
      const sketch = JSON.stringify({
        type: 'excalidraw',
        version: 2,
        elements: [],
        appState: {},
        files: {},
      })
      for (const [kind, source] of [
        ['drawio', xml],
        ['excalidraw', sketch],
      ]) {
        items.push(await create('diagrams', { title, kind, source, preview, revision: 0 }))
      }
      const album = await create('blueprints', {
        title,
        members: items.map((item) => item.id),
        revision: 0,
      })
      items.push(album)
      const { url } = await create('links', { target: album.id, includeSource: true })
      await page.goto(url)
      const frame = page.frameLocator('iframe[title="draw.io"]')
      const canvas = frame.locator('.geDiagramContainer').first()
      await canvas.waitFor({ state: 'visible' })
      await page.getByText('Loading draw.io…').waitFor({ state: 'hidden' })
      assert.equal(await button(page, 'Save').count(), 0)
      await canvas.click({ position: { x: 120, y: 120 } })
      await page.keyboard.press('Control+a')
      await page.keyboard.press('ArrowRight')
      await page.getByText('Download to keep your changes').waitFor()
      page.once('dialog', (dialog) => dialog.dismiss())
      await button(page, 'Next').click()
      assert.equal(await page.getByLabel('Diagram in blueprint').inputValue(), '0')
      await canvas.click({ position: { x: 120, y: 120 } })
      const copy = await download(page, title + '.drawio', () => page.keyboard.press('Control+s'))
      const pages = await page.evaluate((source) => {
        const doc = new DOMParser().parseFromString(source, 'application/xml')
        return [...doc.querySelectorAll('diagram')].map((d) => [
          d.getAttribute('name'),
          d.querySelector('mxGeometry')?.getAttribute('x'),
        ])
      }, copy)
      assert.equal(pages.length, 2)
      assert.equal(pages[0][0], 'One')
      assert.ok(Number(pages[0][1]) > 120)
      assert.deepEqual(pages[1], ['Two', '120'])

      await button(page, 'Next').click()
      await page.locator('.excalidraw canvas.interactive').waitFor()
      await page.mouse.click(610, 380)
      await page.keyboard.press('r')
      await page.mouse.move(410, 355)
      await page.mouse.down()
      await page.mouse.move(540, 460, { steps: 8 })
      await page.mouse.up()
      await page.getByText('Download to keep your changes').waitFor()
      const edited = await download(page, title + '.excalidraw', () =>
        button(page, 'Download copy').click(),
      )
      assert.equal(JSON.parse(edited).elements[0].type, 'rectangle')
      assert.deepEqual(writes, [])
      for (const [item, source] of [
        [items[0], xml],
        [items[1], sketch],
      ]) {
        const current = await (await owner.request.get(origin + '/api/diagrams/' + item.id)).json()
        assert.equal(current.source, source)
        assert.equal(current.diagram.revision, item.revision)
      }
    } finally {
      try {
        // Removing the blueprint also revokes its share.
        for (const item of items.reverse()) await remove(owner, item)
      } finally {
        await browser.close()
      }
    }
  })
}
